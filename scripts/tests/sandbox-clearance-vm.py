"""Disposable guest only: run extension/login audit on synthetic clusters."""
import fcntl
import json
import os
import pathlib
import runpy
import subprocess

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-renewal-caller-vm.py')))
base=fixture['base']; control=fixture['fixture']['control']; checkout=fixture['checkout']; helper=fixture['helper']
receipt=json.loads((control/'provision-receipt.json').read_bytes())
runtime=json.loads((control/'runtime-login-receipt.json').read_bytes())
config=base['config']
pending=control/'operation.pending'; pending.write_bytes(b'synthetic clearance marker'); pending.chmod(0o600)
runner=r'''const M=require('node:module'),p=require('node:path');const {Client}=M.createRequire(p.resolve('backend/package.json'))('pg');
const {createSandboxProvisionClient}=require('./scripts/sandbox-provision-client.cjs');const {createPrimaryClientFactory}=require('./backend/src/services/sandboxKeyControlPlane');
const {verifySandboxClearance}=require('./scripts/getprio-sandbox-clearance.cjs');let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{
let clients=[];try{const v=JSON.parse(input),url=new URL(v.config.adminUrl);url.pathname='/getprio_sandbox';
clients=[createSandboxProvisionClient({connectionString:v.config.adminUrl,Client}),createPrimaryClientFactory({connectionString:v.config.productionUrl,Client})(),createSandboxProvisionClient({connectionString:url.href,Client})];
for(const c of clients)await c.connect();
await clients[0].query('BEGIN');try{await clients[0].query('CREATE SCHEMA synthetic_language_probe');
await clients[0].query('GRANT CREATE ON SCHEMA synthetic_language_probe TO getprio_sandbox_runtime');
await clients[0].query('SET LOCAL ROLE getprio_sandbox_runtime');let denied=false;
try{await clients[0].query("CREATE FUNCTION synthetic_language_probe.unsafe() RETURNS integer LANGUAGE c AS '$libdir/btree_gist','gbt_int4_consistent'")}catch(error){denied=error.code==='42501'}
if(!denied)throw Error();}finally{await clients[0].query('ROLLBACK')}
const r=await verifySandboxClearance({admin:clients[0],production:clients[1],target:clients[2],receipt:v.receipt,loginRoleId:v.loginRoleId});
if(!r.recoveryVerified||!r.extensionSurfaceVerified||r.safeToClear!==false)throw Error();
await clients[2].query('CREATE FUNCTION public.synthetic_unsafe() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$');
try{let rejected=false;try{await verifySandboxClearance({admin:clients[0],production:clients[1],target:clients[2],receipt:v.receipt,loginRoleId:v.loginRoleId})}catch{rejected=true}if(!rejected)throw Error();}
finally{await clients[2].query('DROP FUNCTION public.synthetic_unsafe()')}
for(const c of clients)await c.end();process.stdout.write('ok');
}catch{for(const c of clients)try{await c.end()}catch{}process.exit(1)}});'''
fd=os.open(base['lock'],os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    with base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
        with base['operator'].bridge_context(fd,base['verify'](fd)):
            result=subprocess.run(['/usr/bin/node','-e',runner],cwd=checkout,env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},
                input=json.dumps({'config':config,'receipt':receipt,'loginRoleId':runtime['loginRoleId']}).encode(),
                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=120,check=True,pass_fds=(fd,))
            if result.stdout!=b'ok': raise AssertionError('clearance failed')
finally: os.close(fd)
print('PASS: synthetic restricted-login extension clearance over the private bridge.')

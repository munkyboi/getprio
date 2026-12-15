"""Disposable VM: independently replay schema into a synthetic scratch DB."""
import fcntl
import json
import os
import pathlib
import runpy
import subprocess

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-schema-evidence-vm.py')))
base=fixture['base']; checkout=fixture['checkout']; control=fixture['control']
receipt=fixture['receipt']; runtime=fixture['runtime']; config=fixture['config']
runner=r'''const M=require('node:module'),p=require('node:path'),fs=require('node:fs');
const {Client}=M.createRequire(p.resolve('backend/package.json'))('pg');
const {createSandboxProvisionClient}=require('./scripts/sandbox-provision-client.cjs');
const {orderedMigrationFiles}=require('./scripts/helpers/migration-order.cjs');
const {measureSandboxSchema}=require('./scripts/getprio-sandbox-schema-evidence.cjs');let input='';
process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{let clients=[];try{
const v=JSON.parse(input),url=new URL(v.config.adminUrl),targetUrl=new URL(v.config.adminUrl);targetUrl.pathname='/getprio_sandbox';
const admin=createSandboxProvisionClient({connectionString:v.config.adminUrl,Client});
const target=createSandboxProvisionClient({connectionString:targetUrl.href,Client});clients=[admin,target];await admin.connect();await target.connect();
const a=(await admin.query("SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster")).rows[0];
const t=(await target.query("SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster,oid::text AS db FROM pg_catalog.pg_database WHERE datname=current_database() ")).rows[0];
if(a.cluster!==t.cluster)throw Error();
await admin.query('CREATE DATABASE getprio_schema_reference OWNER getprio_sandbox_owner');
await admin.query('REVOKE ALL ON DATABASE getprio_schema_reference FROM PUBLIC');
await admin.query('GRANT CONNECT ON DATABASE getprio_schema_reference TO getprio_sandbox_runtime');
const ref=new Client({host:v.socketDirectory,port:55432,user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),database:'getprio_schema_reference'});
clients.push(ref);await ref.connect();const r=(await ref.query("SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster,oid::text AS db FROM pg_catalog.pg_database WHERE datname=current_database() ")).rows[0];
if(r.cluster!==a.cluster||r.db===t.db)throw Error();
const files=[p.resolve('database/init.sql'),...orderedMigrationFiles(p.resolve('database/migrations')),p.resolve('database/sandbox/identity-projection.sql'),p.resolve('database/sandbox/empty-fk-bootstrap.sql')];
await ref.query('SET ROLE getprio_sandbox_owner');for(let i=0;i<files.length;i++){
 if(i===files.length-2)await ref.query("SET getprio.sandbox_identity_projection = 'enabled'");
 await ref.query(fs.readFileSync(files[i],'utf8'));
 if(i>0&&i<files.length-2)await ref.query('INSERT INTO schema_migrations (filename) VALUES ($1)',[p.basename(files[i])]);
}await ref.query('RESET ROLE');
const source=fs.readFileSync('scripts/getprio-sandbox-provisioner.cjs','utf8');
const grants=source.match(/await checkTarget\(\); await target\.query\(`(REVOKE ALL ON SCHEMA public FROM PUBLIC;[\s\S]*?GRANT EXECUTE ON FUNCTION pg_control_system\(\) TO \$\{RUNTIME\})`\);/);
if(!grants)throw Error();await ref.query(grants[1].replaceAll('${RUNTIME}','getprio_sandbox_runtime'));
await target.query('SET search_path = pg_catalog, public');await ref.query('SET search_path = pg_catalog, public');
const options={runtimeId:v.receipt.runtimeId,loginRoleId:v.loginRoleId};
const targetHash=await measureSandboxSchema({...options,client:target});const referenceHash=await measureSandboxSchema({...options,client:ref});
if(targetHash!==referenceHash)throw Error('synthetic reference differs');
await target.query('CREATE FUNCTION public.synthetic_reference_drift() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$');
try{if(await measureSandboxSchema({...options,client:target})===referenceHash)throw Error();}
finally{await target.query('DROP FUNCTION public.synthetic_reference_drift()')}
for(const client of clients)await client.end();process.stdout.write(targetHash);
}catch{for(const client of clients)try{await client.end()}catch{}process.exit(1)}});'''
fd=os.open(base['lock'],os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    with base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
        with base['operator'].bridge_context(fd,base['verify'](fd)):
            result=subprocess.run(['/usr/bin/node','-e',runner],cwd=checkout,env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},
                input=json.dumps({'config':config,'receipt':receipt,'loginRoleId':runtime['loginRoleId'],
                                  'socketDirectory':str(base['base']['socket_dir'])}).encode(),stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,timeout=180,check=True,pass_fds=(fd,))
            evidence=result.stdout.decode('ascii')
            if len(evidence)!=64 or any(char not in '0123456789abcdef' for char in evidence): raise AssertionError('reference failed')
finally: os.close(fd)
print('PASS: independently migrated synthetic reference matches target and detects drift; hash='+evidence)

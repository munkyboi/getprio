"""Disposable guest only: test measurement against a synthetic restricted role."""
import hashlib
import json
import pathlib
import runpy
import subprocess

base = runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-supervised-provision-vm.py')))
password = 'synthetic-authority-password-0123456789'
base['query']('127.0.0.1', base['prod_port'], "CREATE ROLE fixture_authority LOGIN PASSWORD '"+password+"'")
role = base['query']('127.0.0.1', base['prod_port'], "SELECT oid FROM pg_roles WHERE rolname='fixture_authority'")
runner = r'''const {createPrimaryClientFactory}=require('./backend/src/services/sandboxKeyControlPlane');
const {measureSandboxAccountBaseline}=require('./backend/src/services/sandboxAccountBaselineMeasurement');
const {Client}=require('node:module').createRequire(require('node:path').resolve('backend/package.json'))('pg');let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',async()=>{
try {const v=JSON.parse(s);v.createClient=createPrimaryClientFactory({connectionString:v.url,Client});delete v.url;
const result=JSON.parse(await measureSandboxAccountBaseline(v));if(result.roleId!==v.expectedRole)throw Error();process.stdout.write('ok');}
catch {process.exit(1)}});'''
cluster = base['prod_cluster']; database = base['prod_db']
fingerprint = lambda value: hashlib.sha256(value.encode()).hexdigest()
data = {'url': f"postgres://fixture_authority:{password}@127.0.0.1:{base['prod_port']}/postgres",
        'release':'b'*40, 'expectedRole':role, 'databaseFingerprint':fingerprint(cluster+':'+database),
        'roleFingerprint':fingerprint(cluster+':'+role), 'base':{'release':'b'*40,
        'productionClusterId':cluster,'productionDatabaseId':database,'expiresAt':int(__import__('time').time()*1000)+30000}}
result = base['actual_run'](['/usr/bin/node','--preserve-symlinks','-e',runner], cwd=base['checkout'],
    input=json.dumps(data).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
if result.returncode or result.stdout != b'ok':
    raise RuntimeError('restricted account measurement failed; role permission or client integration requires investigation')
print('PASS: restricted synthetic authority measured against separate production fixture.')

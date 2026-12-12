"""Disposable VM only: synthetic supervised two-cluster provision/recovery."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
from unittest.mock import patch

source = pathlib.Path(sys.argv[1]).resolve(); root = pathlib.Path(sys.argv[2]).resolve()
unit = sys.argv[3]; sandbox_pid = int(sys.argv[4]); prod_port = int(sys.argv[5])
pg = pathlib.Path('/usr/lib/postgresql/18/bin'); password = 'synthetic-fixture-password-123456789'
env = {'PATH':'/usr/bin:/bin', 'HOME':'/nonexistent', 'PGPASSWORD':password}
def query(host, port, sql, namespace=None):
    command = [str(pg/'psql'), '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', host,
               '-p', str(port), '-U', 'postgres', '-d', 'postgres', '-c', sql]
    if namespace: command = ['/usr/bin/nsenter', '-t', str(namespace), '-n', *command]
    return subprocess.run(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=30).stdout.decode().strip()
production = query('127.0.0.1', prod_port, "SELECT (pg_control_system()).system_identifier::text||'|'||d.oid::text||'|'||r.oid::text FROM pg_database d, pg_roles r WHERE d.datname=current_database() AND r.rolname=current_user")
prod_cluster, prod_db, prod_role = production.split('|')
sandbox_cluster = query('127.0.0.1', 55432, 'SELECT (pg_control_system()).system_identifier::text', sandbox_pid)
if sandbox_cluster == prod_cluster: raise ValueError('synthetic clusters collide')
query('127.0.0.1', prod_port, "CREATE TABLE synthetic_sentinel(value text); INSERT INTO synthetic_sentinel VALUES ('preserved')")
checkout = root/'checkout'; shutil.copytree(source, checkout)
core = checkout/'scripts/getprio-sandbox-provisioner.cjs'
core.write_text(core.read_text().replace('} catch { failed = true; }', "} catch (error) { console.error('synthetic core failure:', error.stack); failed = true; }")
    .replace('    await target.query(sql[i]);', "    try { await target.query(sql[i]); } catch (error) { console.error('synthetic migration index', i, 'bytes', Buffer.byteLength(sql[i])); throw error; }"))
backend = checkout/'backend'; (backend/'node_modules').symlink_to('/usr/share/nodejs', target_is_directory=True)
socket_dir = root/'bridge'
bridge_path = checkout/'scripts/sandbox-db-provision-bridge.cjs'
bridge_path.write_text(bridge_path.read_text().replace("'/run/getprio-sandbox-provision'", repr(str(socket_dir))).replace('getprio-sandbox-db.service',unit))
client_path = checkout/'scripts/sandbox-provision-client.cjs'
client_path.write_text(client_path.read_text().replace("'/run/getprio-sandbox-provision'", repr(str(socket_dir))))
supervisor = checkout/'scripts/sandbox-bridge-supervisor.py'
with supervisor.open('a') as handle:
    handle.write('\nDIRECTORY = pathlib.Path('+repr(str(socket_dir))+')\nSOCKET = DIRECTORY / ".s.PGSQL.55432"\nBRIDGE = '+repr(str(bridge_path))+'\n')
def load(name, path):
    spec = importlib.util.spec_from_file_location(name,path)
    value = importlib.util.module_from_spec(spec); spec.loader.exec_module(value); return value
operator = load('fixture_operator',checkout/'scripts/getprio-sandbox-provision-operator.py')
recovery = load('fixture_recovery',checkout/'scripts/getprio-sandbox-recovery-operator.py')
control = root/'control'; control.mkdir(mode=0o700)
lock=control/'writer.lock'; lock.write_bytes(b''); lock.chmod(0o600)
pending=control/'operation.pending'; pending.write_bytes(b'pending'); pending.chmod(0o600)
complete=control/'installation.complete'; complete.write_bytes(b'getprio-runtime-lock-v1\n'); complete.chmod(0o600)
manifest=control/'credentials.json'; digest='a'*64
config={'adminUrl':f'postgres://postgres:{password}@127.0.0.1:55432/postgres',
        'productionUrl':f'postgres://postgres:{password}@127.0.0.1:{prod_port}/postgres',
        'sourceDigest':digest,'release':'b'*40,'clusterMode':'separate',
        'sandboxClusterFingerprint':hashlib.sha256(sandbox_cluster.encode()).hexdigest()}
manifest.write_bytes(json.dumps(config).encode()); manifest.chmod(0o600)
fp=lambda cluster, oid:hashlib.sha256(f'{cluster}:{oid}'.encode()).hexdigest()
operator.ROOT=checkout; operator.LOCK=lock; operator.PENDING=pending; operator.MANIFEST=manifest; operator.NODE=pathlib.Path('/usr/bin/node')
operator.PROD_DB=fp(prod_cluster,prod_db); operator.PROD_ROLE=fp(prod_cluster,prod_role)
operator.__file__=str(checkout/'scripts/getprio-sandbox-provision-operator.py')
operator.ancestors=lambda _:None; operator.closure_digest=lambda:digest
operator.MACHINE_SHA256=hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()
operator.NODE_SHA256=hashlib.sha256(operator.NODE.read_bytes()).hexdigest()
def verify(fd):
    opened,named,marker=os.fstat(fd),lock.stat(),pending.stat()
    if (opened.st_dev,opened.st_ino)!=(named.st_dev,named.st_ino): raise ValueError('lock changed')
    if not re.search(r'^lock:\s*\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+',pathlib.Path(f'/proc/self/fdinfo/{fd}').read_text(),re.M): raise ValueError('no lock')
    return opened.st_dev,opened.st_ino,marker.st_dev,marker.st_ino
operator.verify_lock=verify
actual_run=subprocess.run
def fixture_run(args, **kwargs):
    if args[0]=='/usr/bin/systemctl': args=[unit if x=='getprio-sandbox-db.service' else x for x in args]
    if args[0]=='/usr/bin/node':
        args=[args[0],'--preserve-symlinks',*args[1:]]
        kwargs['stderr']=subprocess.PIPE
    try: return actual_run(args,**kwargs)
    except subprocess.CalledProcessError as error:
        if error.stderr: print(error.stderr.decode('utf8','replace'),file=sys.stderr)
        raise
recovery.ROOT=checkout; recovery.CHILD=checkout/'scripts/getprio-sandbox-recovery-child.cjs'
recovery.__file__=str(checkout/'scripts/getprio-sandbox-recovery-operator.py'); recovery.load_helper=lambda:operator
fd=os.open(lock,os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    os.environ['GETPRIO_RUNTIME_LOCK_FD']=str(fd); sys.argv=['fixture','--writers-independently-frozen']
    with patch.object(subprocess,'run',side_effect=fixture_run):
        if operator.main()!=75: raise AssertionError('provision did not retain pending')
finally: os.close(fd)
receipt=json.loads((control/'provision-receipt.json').read_bytes())
if receipt['version']!=2 or receipt['sandboxClusterId']!=sandbox_cluster or receipt['productionClusterId']!=prod_cluster or not pending.exists():
    raise AssertionError('wrong receipt')
with patch.object(subprocess,'run',side_effect=fixture_run):
    if recovery.main()!=75: raise AssertionError('recovery did not retain pending')
login_script = r'''const M=require('node:module'),p=require('node:path');
const {Client}=M.createRequire(p.resolve('backend/package.json'))('pg');
const {createPrimaryClientFactory}=require('./backend/src/services/sandboxKeyControlPlane');
const {createSandboxProvisionClient}=require('./scripts/sandbox-provision-client.cjs');
const {provisionRuntimeLogin}=require('./scripts/getprio-sandbox-runtime-login.cjs');let input='';
process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{let admin,production,login,bad;try{
 const v=JSON.parse(input);admin=createSandboxProvisionClient({connectionString:v.adminUrl,Client});
 production=createPrimaryClientFactory({connectionString:v.productionUrl,Client,timeoutMs:30000})();
 await admin.connect();await production.connect();
 let result;try{result=await provisionRuntimeLogin({admin,production,password:v.loginPassword,runtimeId:v.runtimeId,
  sandboxClusterFingerprint:v.sandboxClusterFingerprint,productionDatabaseFingerprint:v.productionDatabaseFingerprint,
  productionRoleFingerprint:v.productionRoleFingerprint,persistMarker:async()=>true})}catch(error){
   if(!v.force)throw error;
   const restored=await admin.query(`SELECT current_setting('log_statement') AS statement,current_setting('log_min_duration_statement') AS duration,
    current_setting('log_parameter_max_length') AS parameters,current_setting('log_parameter_max_length_on_error') AS error_parameters,
    current_setting('log_min_error_statement') AS error_statement,current_setting('log_error_verbosity') AS verbosity`);
   const s=restored.rows[0];if(s.statement!=='all'||s.duration!=='0'||s.parameters!=='-1'||s.error_parameters!=='-1'||s.error_statement!=='error'||s.verbosity!=='verbose')throw Error('logging not restored');
   await admin.end();await production.end();process.stdout.write('fixture-forced-pass');return;
  }
 if(v.force)throw Error('forced error unexpectedly succeeded');
 if(result.pendingReview!==true)throw Error('pending');
 const url=new URL(v.adminUrl);url.pathname='/getprio_sandbox';url.username='getprio_sandbox_login';url.password=v.loginPassword;
 login=createSandboxProvisionClient({connectionString:url.href,Client});await login.connect();
 const q=await login.query(`SELECT current_user AS role,has_table_privilege(current_user,'developer_api_profiles','SELECT') AS can_read,
  has_schema_privilege(current_user,'public','CREATE') AS can_create`);
 if(q.rows[0].role!=='getprio_sandbox_login'||q.rows[0].can_read!==true||q.rows[0].can_create!==false)throw Error('privileges');
 await login.end();login=null;url.password='synthetic_incorrect_password_12345678901234567890';
 bad=createSandboxProvisionClient({connectionString:url.href,Client});let rejected=false;
 try{await bad.connect()}catch{rejected=true}if(!rejected)throw Error('bad password accepted');
 try{await bad.end()}catch{}bad=null;await admin.end();await production.end();process.stdout.write('fixture-login-pass');
 }catch(error){for(const c of [login,bad,admin,production])try{await c?.end()}catch{}console.error('synthetic login failure:',error.message);process.exit(1)}});'''
login_fd=os.open(lock,os.O_RDWR); fcntl.flock(login_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
login_input={'adminUrl':config['adminUrl'],'productionUrl':config['productionUrl'],'runtimeId':receipt['runtimeId'],
             'sandboxClusterFingerprint':config['sandboxClusterFingerprint'],'productionDatabaseFingerprint':operator.PROD_DB,
             'productionRoleFingerprint':operator.PROD_ROLE,'loginPassword':'synthetic_fixture_password_0123456789_abcdefghijklmnopqrstuvwxyz'}
try:
    with patch.object(subprocess,'run',side_effect=fixture_run):
        login_core=checkout/'scripts/getprio-sandbox-runtime-login.cjs'
        original=login_core.read_text()
        changed=original.replace('CREATE ROLE ${LOGIN} LOGIN INHERIT', 'CREATE ROLE postgres LOGIN INHERIT')
        if changed==original: raise AssertionError('failure injection unavailable')
        login_core.write_text(changed)
        try:
            with operator.bridge_context(login_fd,verify(login_fd)):
                result=subprocess.run(['/usr/bin/node','-e',login_script],cwd=checkout,input=json.dumps({**login_input,'force':True}).encode(),
                    env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120,check=True,pass_fds=(login_fd,))
                if result.stdout != b'fixture-forced-pass': raise AssertionError('forced failure verification failed')
        finally: login_core.write_text(original)
        with operator.bridge_context(login_fd,verify(login_fd)):
            result=subprocess.run(['/usr/bin/node','-e',login_script],cwd=checkout,input=json.dumps(login_input).encode(),
                env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120,check=True,pass_fds=(login_fd,))
            if result.stdout != b'fixture-login-pass': raise AssertionError('login verification failed')
finally: os.close(login_fd)
logs=actual_run(['/usr/bin/journalctl','--unit',unit,'--no-pager','--output=cat'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30,check=True).stdout
if login_input['loginPassword'].encode() in logs or b'SCRAM-SHA-256$' in logs:
    raise AssertionError('synthetic credential found in database logs')
if not pending.exists() or query('127.0.0.1',prod_port,'SELECT value FROM synthetic_sentinel')!='preserved' or socket_dir.exists():
    raise AssertionError('fixture cleanup or production sentinel failed')
print('PASS: synthetic separate-cluster runtime SCRAM login, access and rejection verified; pending retained.')

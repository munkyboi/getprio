"""Disposable VM only: extend supervised provisioning with actual runtime operator."""
import pathlib
import runpy

base=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-supervised-provision-vm.py')))
for name in ('os','fcntl','json','subprocess','patch','operator','recovery','lock','verify','fixture_run','checkout',
             'config','receipt','pending','query','prod_port','socket_dir','unit','actual_run','load','control'):
    globals()[name]=base[name]
runtime=load('fixture_runtime',checkout/'scripts/getprio-sandbox-runtime-operator.py')
runtime.ROOT=checkout; runtime.RUNTIME_MANIFEST=control/'runtime-login.json'
runtime.CHILD=checkout/'scripts/getprio-sandbox-runtime-child.cjs'
runtime.__file__=str(checkout/'scripts/getprio-sandbox-runtime-operator.py'); runtime.load_recovery=lambda:recovery
password='synthetic_fixture_password_0123456789_abcdefghijklmnopqrstuvwxyz'
runtime.RUNTIME_MANIFEST.write_bytes(json.dumps({'release':config['release'],'sourceDigest':config['sourceDigest'],'loginPassword':password}).encode())
runtime.RUNTIME_MANIFEST.chmod(0o600)
with patch.object(subprocess,'run',side_effect=fixture_run):
    if runtime.main()!=75: raise AssertionError('runtime operator did not retain pending')
runtime_receipt=json.loads((control/'runtime-login-receipt.json').read_bytes())
if runtime_receipt['runtimeId']!=receipt['runtimeId'] or password in json.dumps(runtime_receipt) or not pending.exists():
    raise AssertionError('invalid runtime receipt')
login_script=r'''const M=require('node:module'),p=require('node:path');const {Client}=M.createRequire(p.resolve('backend/package.json'))('pg');
const {createSandboxProvisionClient}=require('./scripts/sandbox-provision-client.cjs');let input='';
process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{let c,bad;try{const v=JSON.parse(input),url=new URL(v.url);
url.pathname='/getprio_sandbox';url.username='getprio_sandbox_login';url.password=v.password;
c=createSandboxProvisionClient({connectionString:url.href,Client});await c.connect();
const r=await c.query(`SELECT current_user AS role,has_table_privilege(current_user,'developer_api_profiles','SELECT') AS read,
has_schema_privilege(current_user,'public','CREATE') AS create`);
if(r.rows[0].role!=='getprio_sandbox_login'||r.rows[0].read!==true||r.rows[0].create!==false)throw Error('privileges');
await c.end();c=null;url.password='synthetic_wrong_password_0123456789_abcdefghijklmnopqrst';
bad=createSandboxProvisionClient({connectionString:url.href,Client});let rejected=false;try{await bad.connect()}catch{rejected=true}
if(!rejected)throw Error('wrong password accepted');try{await bad.end()}catch{}bad=null;process.stdout.write('login-ok')
}catch{for(const x of [c,bad])try{await x?.end()}catch{}process.exit(1)}});'''
fd=os.open(lock,os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    with patch.object(subprocess,'run',side_effect=fixture_run):
        with operator.bridge_context(fd,verify(fd)):
            result=subprocess.run(['/usr/bin/node','-e',login_script],cwd=checkout,
                input=json.dumps({'url':config['adminUrl'],'password':password}).encode(),env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},
                stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120,check=True,pass_fds=(fd,))
            if result.stdout!=b'login-ok': raise AssertionError('synthetic login failed')
finally: os.close(fd)
logs=actual_run(['/usr/bin/journalctl','--unit',unit,'--no-pager','--output=cat'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30,check=True).stdout
if password.encode() in logs or b'SCRAM-SHA-256$' in logs: raise AssertionError('synthetic credential in log')
if not pending.exists() or socket_dir.exists() or query('127.0.0.1',prod_port,'SELECT value FROM synthetic_sentinel')!='preserved':
    raise AssertionError('fixture boundary changed')
print('PASS: actual runtime operator, separate-cluster SCRAM login and pending receipt verified.')

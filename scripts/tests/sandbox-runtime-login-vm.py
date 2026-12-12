"""Disposable VM only: extend the shared supervised provisioning fixture."""
import pathlib
import runpy

base = runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-supervised-provision-vm.py')))
for name in ('os', 'fcntl', 'json', 'subprocess', 'patch', 'operator', 'lock', 'verify', 'fixture_run',
             'checkout', 'config', 'receipt', 'pending', 'query', 'prod_port', 'socket_dir', 'unit', 'actual_run'):
    globals()[name] = base[name]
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

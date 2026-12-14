"""Disposable VM: measure a synthetic separate-cluster baseline via bridge."""
import pathlib
import runpy

base=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-runtime-login-vm.py')))
for name in ('os','fcntl','json','subprocess','patch','operator','lock','verify','fixture_run','checkout','config',
             'pending','query','prod_port','socket_dir','receipt','login_input'):
    globals()[name]=base[name]
script=r'''const {measureSandboxBaseline}=require('./backend/src/services/sandboxBaselineMeasurement');
const {createSandboxProvisionClient}=require('./scripts/sandbox-provision-client.cjs');let s='';
process.stdin.on('data',x=>s+=x);process.stdin.on('end',async()=>{try{const v=JSON.parse(s),u=new URL(v.adminUrl);
u.pathname='/getprio_sandbox';u.username='getprio_sandbox_login';u.password=v.loginPassword;
const result=await measureSandboxBaseline({productionUrl:v.productionUrl,sandboxUrl:u.href,sandboxBridge:true,sandboxClientFactory:createSandboxProvisionClient,
 productionDatabaseFingerprint:v.productionDatabaseFingerprint,productionRoleFingerprint:v.productionRoleFingerprint,release:v.release,
 sandboxClusterFingerprint:v.sandboxClusterFingerprint,sandboxDatabaseId:v.sandboxDatabaseId,sandboxRoleId:v.sandboxRoleId});
process.stdout.write(result)}catch{process.exit(1)}});'''
fd=os.open(lock,os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    role_id=query('127.0.0.1',55432,"SELECT oid::text FROM pg_roles WHERE rolname='getprio_sandbox_login'",base['base']['sandbox_pid'])
    payload={**login_input,'release':config['release'],'sandboxDatabaseId':receipt['sandboxId'],'sandboxRoleId':role_id}
    with patch.object(subprocess,'run',side_effect=fixture_run):
        with operator.bridge_context(fd,verify(fd)):
            result=subprocess.run(['/usr/bin/node','-e',script],cwd=checkout,input=json.dumps(payload).encode(),
                env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                timeout=120,check=True,pass_fds=(fd,))
            wrong=subprocess.run(['/usr/bin/node','-e',script],cwd=checkout,input=json.dumps({**payload,'sandboxRoleId':'99999999'}).encode(),
                env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                timeout=120,check=False,pass_fds=(fd,))
            if wrong.returncode==0: raise AssertionError('wrong sandbox role accepted')
    baseline=json.loads(result.stdout)
    if (baseline['clusterId']!=receipt['sandboxClusterId'] or baseline['databaseId']!=receipt['sandboxId'] or
            baseline['productionClusterId']!=receipt['productionClusterId'] or baseline['release']!=config['release']):
        raise AssertionError('baseline identity mismatch')
finally: os.close(fd)
if not pending.exists() or socket_dir.exists() or query('127.0.0.1',prod_port,'SELECT value FROM synthetic_sentinel')!='preserved':
    raise AssertionError('fixture boundary changed')
print('PASS: separate synthetic baseline measured over private bridge; pending retained.')

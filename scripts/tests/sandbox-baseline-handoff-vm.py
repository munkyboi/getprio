"""Disposable guest only: test receipt-linked publication and OS access."""
import hashlib
import pathlib
import pwd
import runpy
import sys
from types import SimpleNamespace

base = runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-runtime-operator-vm.py')))
for name in ('os', 'fcntl', 'json', 'subprocess', 'patch', 'operator', 'recovery', 'lock', 'verify',
             'fixture_run', 'checkout', 'config', 'receipt', 'pending', 'actual_run', 'load', 'control',
             'runtime_receipt', 'password'):
    globals()[name] = base[name]
account = pwd.getpwnam('nobody')
unrelated = pwd.getpwnam('www-data')
if account.pw_uid == unrelated.pw_uid or account.pw_gid == unrelated.pw_gid:
    raise ValueError('fixture accounts are not distinct')
baseline = load('fixture_baseline', checkout/'scripts/getprio-sandbox-baseline-operator.py')
baseline.ROOT = checkout
baseline.CONTROL = control
baseline.CREDENTIALS = control/'baseline-credentials.json'
dest = checkout.parent/'etc'
dest.mkdir(mode=0o755)
baseline.DESTINATION = dest/'sandbox-isolation-baseline.json'
baseline.MACHINE_SHA256 = hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()
baseline.NODE_SHA256 = hashlib.sha256(pathlib.Path('/usr/bin/node').read_bytes()).hexdigest()
baseline.PRODUCTION_DB = operator.PROD_DB
baseline.PRODUCTION_ROLE = operator.PROD_ROLE
baseline.ancestors = lambda _: None
baseline.closure_digest = lambda: 'd'*64
baseline.load_bridge_helper = lambda: operator
baseline.load_pinned_helper = lambda *_: recovery
fd = os.open(lock, os.O_RDWR)
fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    marker_dev, marker_ino = verify(fd)[2:]
finally:
    os.close(fd)
accounts = {'version': 1, 'release': config['release'], 'sourceDigest': config['sourceDigest'],
            'groups': {'getprio-sandbox-control': account.pw_gid}, 'users': {'getprio-sandbox': account.pw_uid},
            'markerDev': marker_dev, 'markerIno': marker_ino}
(control/'accounts-receipt.json').write_bytes(json.dumps(accounts, separators=(',', ':')).encode())
(control/'accounts-receipt.json').chmod(0o600)
url = 'postgres://getprio_sandbox_login:'+password+'@127.0.0.1:55432/getprio_sandbox'
credentials = {'productionUrl': config['productionUrl'], 'sandboxUrl': url, 'sourceDigest': 'd'*64,
               'release': config['release'], 'clusterMode': 'separate',
               'sandboxClusterFingerprint': config['sandboxClusterFingerprint'],
               'sandboxDatabaseId': receipt['sandboxId'], 'sandboxRoleId': runtime_receipt['loginRoleId']}
baseline.CREDENTIALS.write_bytes(json.dumps(credentials).encode())
baseline.CREDENTIALS.chmod(0o600)
sys.argv = ['fixture', '--writers-independently-frozen', '--existing-pending']
with patch.object(baseline.grp, 'getgrgid', return_value=SimpleNamespace(gr_name='getprio-sandbox-control')), \
     patch.object(baseline.pwd, 'getpwnam', return_value=account), \
     patch.object(subprocess, 'run', side_effect=fixture_run):
    baseline.main()
    before = baseline.DESTINATION.read_bytes()
    runtime_path = control/'runtime-login-receipt.json'
    runtime_raw = runtime_path.read_bytes()
    altered = json.loads(runtime_raw)
    altered['loginRoleId'] = '999999999'
    runtime_path.write_bytes(json.dumps(altered, separators=(',', ':')).encode())
    try:
        try:
            baseline.main()
        except ValueError:
            pass
        else:
            raise AssertionError('mismatched receipt accepted')
        if baseline.DESTINATION.read_bytes() != before or not pending.exists():
            raise AssertionError('mismatch changed publication or marker')
    finally:
        runtime_path.write_bytes(runtime_raw)
for user, allowed in ((account, True), (unrelated, False)):
    result = actual_run(['/usr/bin/setpriv', '--reuid', str(user.pw_uid), '--regid', str(user.pw_gid),
                         '--clear-groups', '/bin/cat', str(baseline.DESTINATION)],
                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
    if (result.returncode == 0) != allowed or (allowed and result.stdout != before):
        raise AssertionError('baseline access check failed')
print('PASS: receipt-linked baseline publication, mismatch retention and distinct-user access.')

"""Disposable guest only: extend the verified synthetic baseline handoff."""
import hashlib
import json
import pathlib
import runpy
import subprocess
import sys

base=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-baseline-handoff-vm.py')))
helper=base['baseline']; control=base['control']; checkout=base['checkout']
password='synthetic-authority-password-0123456789'
base['base']['query']('127.0.0.1',base['base']['prod_port'],"CREATE ROLE fixture_authority LOGIN PASSWORD '"+password+"'")
role=base['base']['query']('127.0.0.1',base['base']['prod_port'],"SELECT oid FROM pg_roles WHERE rolname='fixture_authority'")
main_baseline=json.loads(helper.DESTINATION.read_bytes())
publisher=base['load']('fixture_account_publisher',checkout/'scripts/getprio-sandbox-account-baseline-operator.py')
publisher.ROOT=checkout; publisher.CONTROL=control; publisher.BASELINE=helper.DESTINATION
publisher.DESTINATION=helper.DESTINATION.parent/'sandbox-account-authority-role.json'
publisher.CONFIG=control/'account-credentials.json'; publisher.load_helper=lambda:helper
fingerprint=hashlib.sha256((main_baseline['productionClusterId']+':'+role).encode()).hexdigest()
config={'accountUrl':f"postgres://fixture_authority:{password}@127.0.0.1:{base['base']['prod_port']}/postgres",
        'roleFingerprint':fingerprint,'release':main_baseline['release'],'sourceDigest':'d'*64}
publisher.CONFIG.write_bytes(json.dumps(config).encode()); publisher.CONFIG.chmod(0o600)
publisher.DESTINATION.write_bytes(b'old synthetic baseline'); publisher.DESTINATION.chmod(0o640)
sys.argv=['fixture','--writers-independently-frozen','--existing-pending']
with base['patch'].object(helper.grp,'getgrgid',return_value=base['SimpleNamespace'](gr_name='getprio-sandbox-control')), \
     base['patch'].object(helper.pwd,'getpwnam',return_value=base['account']), \
     base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
    publisher.main()
    previous=publisher.DESTINATION.read_bytes()
    publisher.CONFIG.write_bytes(json.dumps({**config,'roleFingerprint':'f'*64}).encode())
    try:
        try:
            publisher.main()
        except (ValueError, subprocess.CalledProcessError):
            pass
        else:
            raise AssertionError('wrong role fingerprint accepted')
        if publisher.DESTINATION.read_bytes()!=previous or not base['pending'].exists():
            raise AssertionError('failure changed published baseline or marker')
    finally:
        publisher.CONFIG.write_bytes(json.dumps(config).encode())
result=json.loads(publisher.DESTINATION.read_bytes())
if result['roleId']!=role or not base['pending'].exists(): raise AssertionError('invalid publication')
backups=list(publisher.DESTINATION.parent.glob('.account-baseline-auto-backup-*'))
if len(backups)!=1 or backups[0].read_bytes()!=b'old synthetic baseline': raise AssertionError('backup missing')
for user,allowed in ((base['account'],True),(base['unrelated'],False)):
    response=base['actual_run'](['/usr/bin/setpriv','--reuid',str(user.pw_uid),'--regid',str(user.pw_gid),
                               '--clear-groups','/bin/cat',str(publisher.DESTINATION)],
                               stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10)
    if (response.returncode==0)!=allowed: raise AssertionError('role baseline access failed')
print('PASS: account baseline published via restricted synthetic role; backup and access verified.')

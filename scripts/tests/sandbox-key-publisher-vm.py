"""Disposable guest: publish a separate synthetic key-role baseline under lock."""
import fcntl
import hashlib
import json
import os
import pathlib
import runpy
import subprocess
import sys
from types import SimpleNamespace

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-account-publisher-vm.py')))
base=fixture['base']; helper=fixture['helper']; account_operator=fixture['publisher']; checkout=base['checkout']
account_path=account_operator.DESTINATION; account_before=account_path.read_bytes()
main_baseline=json.loads(helper.DESTINATION.read_bytes())
password='synthetic-key-authority-password-0123456789'
base['base']['query']('127.0.0.1',base['base']['prod_port'],"CREATE ROLE fixture_key_authority LOGIN PASSWORD '"+password+"'")
role=base['base']['query']('127.0.0.1',base['base']['prod_port'],"SELECT oid FROM pg_roles WHERE rolname='fixture_key_authority'")
key=base['load']('fixture_key_publisher',checkout/'scripts/getprio-sandbox-key-baseline-operator.py')
key.load_operator=lambda:account_operator
key.CONFIG=base['control']/'key-credentials.json'
keydir=helper.DESTINATION.parent/'sandbox-key-authority';keydir.mkdir(mode=0o750)
os.chown(keydir,0,base['account'].pw_gid)
key.DESTINATION=keydir/'role.json'
fingerprint=hashlib.sha256((main_baseline['productionClusterId']+':'+role).encode()).hexdigest()
config={'accountUrl':f"postgres://fixture_key_authority:{password}@127.0.0.1:{base['base']['prod_port']}/postgres",
        'roleFingerprint':fingerprint,'release':main_baseline['release'],'sourceDigest':'d'*64}
key.CONFIG.write_bytes(json.dumps(config).encode());key.CONFIG.chmod(0o600)
fd=os.open(base['lock'],os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    identity=base['verify'](fd); renewal=(identity,lambda:base['verify'](fd))
    sys.argv=['fixture','--writers-independently-frozen','--existing-pending']
    with base['patch'].object(helper.grp,'getgrgid',return_value=SimpleNamespace(gr_name='getprio-sandbox-control')), \
         base['patch'].object(helper.pwd,'getpwnam',return_value=base['account']), \
         base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
        key.main(fd,renewal)
        before=key.DESTINATION.read_bytes()
        key.CONFIG.write_bytes(json.dumps({**config,'roleFingerprint':'f'*64}).encode())
        try:
            try: key.main(fd,renewal)
            except (ValueError, subprocess.CalledProcessError): pass
            else: raise AssertionError('wrong key role accepted')
            if key.DESTINATION.read_bytes()!=before or not base['pending'].exists():
                raise AssertionError('mismatch changed key evidence or marker')
        finally: key.CONFIG.write_bytes(json.dumps(config).encode())
    if json.loads(key.DESTINATION.read_bytes())['roleId']!=role or account_path.read_bytes()!=account_before:
        raise AssertionError('key publication changed account evidence')
    if not base['pending'].exists(): raise AssertionError('pending removed')
    directory_info=keydir.stat(); file_info=key.DESTINATION.stat(); config_info=key.CONFIG.stat()
    if (directory_info.st_uid!=0 or directory_info.st_gid!=base['account'].pw_gid or directory_info.st_mode&0o777!=0o750 or
            file_info.st_uid!=0 or file_info.st_gid!=base['account'].pw_gid or file_info.st_mode&0o777!=0o640 or
            config_info.st_uid!=0 or config_info.st_mode&0o777!=0o600):
        raise AssertionError('unsafe baseline or credential permissions')
    for user,allowed in ((base['account'],True),(base['unrelated'],False)):
        result=base['actual_run'](['/usr/bin/setpriv','--reuid',str(user.pw_uid),'--regid',str(user.pw_gid),
                                  '--clear-groups','/bin/cat',str(key.DESTINATION)],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10)
        if (result.returncode==0)!=allowed: raise AssertionError('key baseline access mismatch')
        writable=base['actual_run'](['/usr/bin/setpriv','--reuid',str(user.pw_uid),'--regid',str(user.pw_gid),
                                    '--clear-groups','/usr/bin/test','-w',str(keydir)],timeout=10)
        if writable.returncode==0: raise AssertionError('key directory writable')
        credential=base['actual_run'](['/usr/bin/setpriv','--reuid',str(user.pw_uid),'--regid',str(user.pw_gid),
                                      '--clear-groups','/usr/bin/test','-r',str(key.CONFIG)],timeout=10)
        if credential.returncode==0: raise AssertionError('private credential readable')
finally: os.close(fd)
print('PASS: separate synthetic key baseline, retained account evidence and group access.')

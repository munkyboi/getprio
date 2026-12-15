"""Disposable guest: key and account publication under one synthetic renewal lock."""
import fcntl
import hashlib
import json
import os
import pathlib
import runpy
import subprocess
import sys
from types import SimpleNamespace

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-rebind-vm.py')))
base=fixture['base']; helper=fixture['helper']; account=fixture['account']; checkout=fixture['checkout']
caller=base['load']('fixture_renewal_caller',checkout/'scripts/getprio-sandbox-renewal-caller.py');caller.CONTROL=fixture['control']
key=base['load']('fixture_key_publisher',checkout/'scripts/getprio-sandbox-key-baseline-operator.py')
key_operator=base['load']('fixture_key_account_operator',checkout/'scripts/getprio-sandbox-account-baseline-operator.py')
for name in ('ROOT','CONTROL','BASELINE','load_helper'):
    setattr(key_operator,name,getattr(account,name))
key.load_operator=lambda:key_operator
key.CONFIG=fixture['control']/'key-credentials.json'
keydir=helper.DESTINATION.parent/'sandbox-key-authority';keydir.mkdir(mode=0o750)
os.chown(keydir,0,base['account'].pw_gid);key.DESTINATION=keydir/'role.json'
password='synthetic-key-renewal-password-0123456789'
base['base']['query']('127.0.0.1',base['base']['prod_port'],"CREATE ROLE fixture_key_renewal LOGIN PASSWORD '"+password+"'")
role=base['base']['query']('127.0.0.1',base['base']['prod_port'],"SELECT oid FROM pg_roles WHERE rolname='fixture_key_renewal'")
baseline=json.loads(helper.DESTINATION.read_bytes())
config={'accountUrl':f"postgres://fixture_key_renewal:{password}@127.0.0.1:{base['base']['prod_port']}/postgres",
        'roleFingerprint':hashlib.sha256((baseline['productionClusterId']+':'+role).encode()).hexdigest(),
        'release':baseline['release'],'sourceDigest':'d'*64}
key.CONFIG.write_bytes(json.dumps(config).encode());key.CONFIG.chmod(0o600)
modules={'baseline':helper,'account':account,'key':key,'pair':fixture['pair'],
         'checkpoint':fixture['checkpoint'],'guard':fixture['guard']}
fd=os.open(base['lock'],os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    sys.argv=['fixture','--writers-independently-frozen','--existing-pending']
    with base['patch'].object(helper.grp,'getgrgid',return_value=SimpleNamespace(gr_name='getprio-sandbox-control')), \
         base['patch'].object(helper.pwd,'getpwnam',return_value=base['account']), \
         base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
        try: caller.run(fd,modules)
        except ValueError as error:
            if str(error)!='sandbox recovery completion remains unverified': raise
        else: raise AssertionError('renewal cleared without audit')
        if not (fixture['control']/'operation.pending').exists() or json.loads(key.DESTINATION.read_bytes())['roleId']!=role:
            raise AssertionError('key publication or pending missing')
        original=key.main
        called=[]
        def fail_key(*_):
            called.append(True)
            raise ValueError('synthetic key failure')
        key.main=fail_key
        try:
            try: caller.run(fd,modules)
            except ValueError as error:
                if str(error)!='synthetic key failure': raise
            else: raise AssertionError('key failure accepted')
            if not called or not (fixture['control']/'operation.pending').exists(): raise AssertionError('key failure lost pending')
        finally: key.main=original
finally: os.close(fd)
print('PASS: synthetic key renewal publishes under lock; missing audit and key failure retain pending.')

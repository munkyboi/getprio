"""Disposable VM: two synthetic publishers across a fresh renewal marker."""
import fcntl
import hashlib
import json
import os
import pathlib
import runpy
import subprocess
from types import SimpleNamespace

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-baseline-pair-vm.py')))
base=fixture['base']; helper=fixture['helper']; account=fixture['account']; pair=fixture['pair']; checkout=fixture['checkout']
account.main=fixture['original']
checkpoint=base['load']('fixture_checkpoint',checkout/'scripts/sandbox-completion-checkpoint.py')
guard=base['load']('fixture_rebind',checkout/'scripts/sandbox-rebind-guard.py')
control=base['control']; bridge=base['operator']; recovery=base['recovery']; credentials=json.loads(helper.CREDENTIALS.read_bytes())
fd=os.open(base['lock'],os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    initial=base['verify'](fd); provision=base['config']
    names={'accounts':'accounts-receipt.json','provision':'provision-receipt.json','runtime':'runtime-login-receipt.json'}
    receipts={key:hashlib.sha256((control/name).read_bytes()).hexdigest() for key,name in names.items()}
    evidence={'version':1,'release':provision['release'],'sourceDigest':provision['sourceDigest'],
              'markerDev':initial[2],'markerIno':initial[3],'receipts':receipts}
    def accept(value):
        return value==evidence and all(hashlib.sha256((control/name).read_bytes()).hexdigest()==receipts[key] for key,name in names.items())
    checkpoint.complete(fd,control,base['verify'],accept,evidence)
    lock_only=lambda handle:(os.fstat(handle).st_dev,os.fstat(handle).st_ino)
    _,marker=checkpoint.begin(fd,control,lock_only,accept)
    with base['patch'].object(helper.grp,'getgrgid',return_value=SimpleNamespace(gr_name='getprio-sandbox-control')), \
         base['patch'].object(helper.pwd,'getpwnam',return_value=base['account']), \
         base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
        renewal=guard.bind(helper,bridge,recovery,checkpoint,fd,evidence,credentials,marker[2])
        pair.publish_pair(fd,helper,account,lambda _:renewal[1](),renewal)
        original=(control/'operation.pending').read_bytes()
        (control/'operation.pending').write_bytes(checkpoint.RENEWAL_PREFIX+b'0'*64+b'\n')
        try:
            try: renewal[1]()
            except ValueError: pass
            else: raise AssertionError('altered operation id accepted')
        finally: (control/'operation.pending').write_bytes(original)
        checkpoint.complete(fd,control,base['verify'],lambda value:accept(value) and bool(renewal[1]()),
                            evidence,operation_id=marker[2])
    if (control/'operation.pending').exists(): raise AssertionError('verified renewal did not complete')
finally: os.close(fd)
print('PASS: fresh nonce rebind and both synthetic publishers completed under one lock.')

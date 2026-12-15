"""Disposable guest: invoke actual caller against two synthetic PG clusters."""
import fcntl
import os
import pathlib
import runpy
import subprocess
from types import SimpleNamespace

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-rebind-vm.py')))
base=fixture['base']; helper=fixture['helper']; account=fixture['account']; pair=fixture['pair']; checkout=fixture['checkout']
caller=base['load']('fixture_renewal_caller',checkout/'scripts/getprio-sandbox-renewal-caller.py')
caller.CONTROL=fixture['control']
modules={'baseline':helper,'account':account,'pair':pair,'checkpoint':fixture['checkpoint'],'guard':fixture['guard']}
fd=os.open(base['lock'],os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
try:
    with base['patch'].object(helper.grp,'getgrgid',return_value=SimpleNamespace(gr_name='getprio-sandbox-control')), \
         base['patch'].object(helper.pwd,'getpwnam',return_value=base['account']), \
         base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
        caller.run(fd,modules,authorize_completion=lambda *_:True)
        if (fixture['control']/'operation.pending').exists(): raise AssertionError('completed renewal left marker')
        original=account.main
        def fail_account(*_args): raise ValueError('synthetic account failure')
        account.main=fail_account
        try:
            try: caller.run(fd,modules)
            except ValueError: pass
            else: raise AssertionError('account failure accepted')
            if not (fixture['control']/'operation.pending').exists(): raise AssertionError('partial renewal lost marker')
        finally: account.main=original
        caller.run(fd,modules,authorize_completion=lambda *_:True)
        if (fixture['control']/'operation.pending').exists(): raise AssertionError('verified retry left marker')
finally: os.close(fd)
print('PASS: synthetic audit authorizes renewal; partial failure retains pending and retries.')

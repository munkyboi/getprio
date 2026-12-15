"""Disposable guest only: publish both baselines under one real flock."""
import fcntl
import os
import pathlib
import runpy
import subprocess
from types import SimpleNamespace

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-account-publisher-vm.py')))
base=fixture['base']; helper=fixture['helper']; account=fixture['publisher']; checkout=fixture['checkout']
pair=base['load']('fixture_baseline_pair',checkout/'scripts/sandbox-baseline-pair.py')
lock=base['lock']; fd=os.open(lock,os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
observed=[]; original=account.main
def run_account(inherited):
    other=os.open(lock,os.O_RDWR)
    try:
        try: fcntl.flock(other,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: observed.append('blocked')
        else: raise AssertionError('pair released lock')
    finally: os.close(other)
    original(inherited)
account.main=run_account
try:
    with base['patch'].object(helper.grp,'getgrgid',return_value=SimpleNamespace(gr_name='getprio-sandbox-control')), \
         base['patch'].object(helper.pwd,'getpwnam',return_value=base['account']), \
         base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
        pair.publish_pair(fd,helper,account,base['verify'])
    if observed!=['blocked'] or not base['pending'].exists(): raise AssertionError('pair state changed')
finally: os.close(fd)
print('PASS: both synthetic baselines published while one real flock remains held.')

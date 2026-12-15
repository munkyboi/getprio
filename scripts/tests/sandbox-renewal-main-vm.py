"""Disposable guest: exercise authenticated main with synthetic runtime adapters."""
import pathlib
import runpy
import shutil
import subprocess
import tempfile
from types import SimpleNamespace

fixture=runpy.run_path(str(pathlib.Path(__file__).with_name('sandbox-renewal-caller-vm.py')))
base=fixture['base']; caller=fixture['caller']; helper=fixture['helper']; modules=fixture['modules']
root=pathlib.Path(tempfile.mkdtemp(prefix='getprio-renewal-main-',dir='/root'))
(root/'scripts').mkdir()
for filename,_ in caller.MODULES.values(): shutil.copyfile(fixture['checkout']/'scripts'/filename,root/'scripts'/filename)
shutil.copyfile(fixture['checkout']/'scripts/getprio-sandbox-renewal-caller.py',root/'scripts/getprio-sandbox-renewal-caller.py')
caller.ROOT=root; caller.__file__=str(root/'scripts/getprio-sandbox-renewal-caller.py')
real_load=caller.load
def load_verified(name):
    real_load(name)
    return modules[name]
caller.load=load_verified
directory=helper.DESTINATION.parent
legacy=[directory/('.baseline-backup-'+'a'*32),directory/('.account-baseline-backup-'+'b'*32)]
for path in legacy: path.write_bytes(b'preserve synthetic legacy'); path.chmod(0o600)
completed=[]; original_pair=modules['pair'].publish_pair
def record_pair(*args):
    original_pair(*args); completed.append(True)
modules['pair'].publish_pair=record_pair
with base['patch'].object(helper.grp,'getgrgid',return_value=SimpleNamespace(gr_name='getprio-sandbox-control')), \
     base['patch'].object(helper.pwd,'getpwnam',return_value=base['account']), \
     base['patch'].object(subprocess,'run',side_effect=base['fixture_run']):
    try: caller.main()
    except ValueError as error:
        if str(error)!='sandbox recovery completion remains unverified': raise
    else: raise AssertionError('main cleared marker without recovery audit')
if completed!=[True]: raise AssertionError('publishers did not both complete')
if not (fixture['fixture']['control']/'operation.pending').exists(): raise AssertionError('main lost pending marker')
if any(path.read_bytes()!=b'preserve synthetic legacy' for path in legacy): raise AssertionError('legacy backup changed')
if len(list(directory.glob('.baseline-auto-backup-*')))>1 or len(list(directory.glob('.account-baseline-auto-backup-*')))>1:
    raise AssertionError('tagged backup retention failed')
print('PASS: main reads pinned modules and holds pending without recovery audit; retained',root)

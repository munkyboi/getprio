"""Disposable guest only: synthetic file setup under a real private flock."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import shutil
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

source=pathlib.Path(os.environ['SYNTHETIC_SOURCE']).resolve()
spec=importlib.util.spec_from_file_location('setup',source/'scripts/getprio-sandbox-service-setup.py')
setup=importlib.util.module_from_spec(spec); spec.loader.exec_module(setup)
root=pathlib.Path(tempfile.mkdtemp(prefix='getprio-sandbox-setup-',dir='/var/tmp')); root.chmod(0o700)
checkout=root/'checkout'; (checkout/'deploy').mkdir(parents=True)
shutil.copytree(source/'deploy/systemd',checkout/'deploy/systemd')
api={key:key+'x'*40 for key in setup.SECRET_KEYS}
api.update({'DATABASE_URL':'postgres://getprio_sandbox_login:synthetic@127.0.0.1:55432/getprio_sandbox','SANDBOX_CONTROL_TOKEN':'t'*43})
config={'release':'a'*40,'sourceDigest':'b'*64,'api':api,'control':{
    'SANDBOX_CONTROL_DATABASE_URL':'postgres://control:synthetic@127.0.0.1:5432/production',
    'SANDBOX_CONTROL_TOKEN':'t'*43,'DEVELOPER_API_KEY_PEPPER':'p'*40}}
raw=json.dumps(config).encode(); credentials={'release':config['release'],'sourceDigest':config['sourceDigest']}
lock=root/'writer.lock'; lock.write_bytes(b''); lock.chmod(0o600)
pending=root/'operation.pending'; pending.write_bytes(b'synthetic pending'); pending.chmod(0o600)
fd=os.open(lock,os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
def verify(handle):
    opened=os.fstat(handle); named=lock.stat(); marker=pending.stat()
    if (opened.st_dev,opened.st_ino)!=(named.st_dev,named.st_ino): raise ValueError('lock changed')
    if 'FLOCK' not in pathlib.Path('/proc/self/fdinfo',str(handle)).read_text(): raise ValueError('lock unavailable')
    return opened.st_dev,opened.st_ino,marker.st_dev,marker.st_ino
bridge=SimpleNamespace(verify_lock=verify); linked=({},b'provision',b'accounts',b'runtime',123)
helper=SimpleNamespace(CREDENTIALS=root/'credentials',RECOVERY_HELPER='r',RECOVERY_HELPER_SHA256='h',
    load_bridge_helper=lambda:bridge,load_pinned_helper=lambda *_:None,
    read_private=lambda path,_:raw if path==root/'manifest' else json.dumps(credentials).encode(),
    linked_receipts=lambda *_:linked,closure_digest=lambda:config['sourceDigest'],ancestors=lambda _:None,
    pinned_file_digest=lambda path:hashlib.sha256(path.read_bytes()).hexdigest())
real_write=setup.write_new
try:
    for scenario in ('success','partial'):
        target=root/scenario; units=target/'units'; environment=target/'environment'; units.mkdir(parents=True); environment.mkdir()
        shutil.copyfile(checkout/'deploy/systemd'/setup.DB_UNIT,units/setup.DB_UNIT)
        calls=[]
        def write(directory,name,data,mode):
            if scenario=='partial' and len(calls)==2: raise OSError('synthetic interruption')
            real_write(directory,name,data,mode); calls.append(name)
        with patch.object(setup,'ROOT',checkout),patch.object(setup,'MANIFEST',root/'manifest'), \
             patch.object(setup,'UNITS',units),patch.object(setup,'ENVIRONMENT',environment), \
             patch.object(setup,'validate_accounts'),patch.object(setup,'write_new',side_effect=write):
            if scenario=='success': setup.run(fd,helper)
            else:
                try: setup.run(fd,helper)
                except OSError: pass
                else: raise AssertionError('partial failure accepted')
                try: setup.run(fd,helper)
                except ValueError: pass
                else: raise AssertionError('partial retry overwrote files')
        if not pending.exists(): raise AssertionError('pending marker removed')
        if scenario=='success':
            if len(calls)!=len(setup.UNIT_HASHES)-1+2: raise AssertionError('missing setup files')
            for path in (environment/'sandbox-api.env',environment/'sandbox-control.env'):
                if path.stat().st_mode&0o777!=0o600: raise AssertionError('unsafe environment mode')
            info=(environment/'sandbox-key-authority').stat()
            if info.st_uid!=0 or info.st_gid!=123 or info.st_mode&0o777!=0o750: raise AssertionError('unsafe key directory')
        elif len(calls)!=2: raise AssertionError('unexpected partial output')
finally: os.close(fd)
print('PASS: new-only synthetic files and partial-failure retention; retained',root)

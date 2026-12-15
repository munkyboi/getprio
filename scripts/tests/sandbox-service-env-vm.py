"""Disposable systemd guest only: validate EnvironmentFile escaping."""
import hashlib
import importlib.util
import json
import os
import pathlib
import secrets
import subprocess
import tempfile

source=pathlib.Path(os.environ['SYNTHETIC_SETUP']).resolve()
spec=importlib.util.spec_from_file_location('setup',source); setup=importlib.util.module_from_spec(spec); spec.loader.exec_module(setup)
root=pathlib.Path(tempfile.mkdtemp(prefix='getprio-sandbox-env-',dir='/var/tmp')); root.chmod(0o700)
token='t'*43
api={key:key+'x'*40 for key in setup.SECRET_KEYS}
api['JWT_SECRET']='synthetic-quote-"-slash-\\-dollar-$-'+'x'*40
api.update({'DATABASE_URL':'postgres://getprio_sandbox_login:synthetic@127.0.0.1:55432/getprio_sandbox','SANDBOX_CONTROL_TOKEN':token})
control={'SANDBOX_CONTROL_DATABASE_URL':'postgres://control:synthetic@127.0.0.1:5432/production',
         'SANDBOX_CONTROL_TOKEN':token,'DEVELOPER_API_KEY_PEPPER':'p'*40}
_,encoded,_=setup.parse_environment(json.dumps({'release':'a'*40,'sourceDigest':'b'*64,'api':api,'control':control}).encode(),123)
envfile=root/'api.env'; envfile.write_bytes(encoded); envfile.chmod(0o600)
digest=hashlib.sha256(api['JWT_SECRET'].encode()).hexdigest(); unit='gps-env-'+secrets.token_hex(8)
show=subprocess.run(['/usr/bin/systemctl','show',unit+'.service','--property=LoadState','--value'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True,timeout=10)
if show.stdout.strip()==b'loaded': raise ValueError('fixture unit collision')
program='import hashlib,os,sys;sys.exit(0 if hashlib.sha256(os.environ["JWT_SECRET"].encode()).hexdigest()==sys.argv[1] else 1)'
try:
    result=subprocess.run(['/usr/bin/systemd-run','--unit='+unit,'--wait','--collect','--quiet',
        '--property=EnvironmentFile='+str(envfile),'/usr/bin/python3','-c',program,digest],
        stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30)
except subprocess.TimeoutExpired:
    raise RuntimeError('fixture state uncertain; inspect only owned unit '+unit)
if result.returncode: raise RuntimeError('systemd environment fixture failed: '+unit)
print('PASS: systemd decoded synthetic escaped secret; retained',root)

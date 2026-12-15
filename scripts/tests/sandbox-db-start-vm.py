"""Disposable guest: real systemd/PG start with synthetic paths and receipts."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import subprocess
import sys
from types import SimpleNamespace

source,work,unit,runtime,unitfile=sys.argv[1:]
work=pathlib.Path(work);data=work/'data';unitfile=pathlib.Path(unitfile)
text=pathlib.Path(source).read_text()
text=text.replace("UNIT = 'getprio-sandbox-db.service'",'UNIT = '+repr(unit))
text=text.replace("FRAGMENT = '/etc/systemd/system/' + UNIT",'FRAGMENT = '+repr(str(unitfile)))
text=text.replace('/usr/lib/postgresql/16/bin','/usr/lib/postgresql/18/bin').replace('/var/lib/getprio-sandbox/postgres',str(data))
text=text.replace('/run/getprio-sandbox-db','/run/'+runtime)
text=text.replace("'User': 'getprio-sandbox-db', 'Group': 'getprio-sandbox-db'", "'User': 'nobody', 'Group': 'nogroup'")
text=text.replace("'RuntimeDirectory':'getprio-sandbox-db'", "'RuntimeDirectory':"+repr(runtime))
module=importlib.util.module_from_spec(importlib.util.spec_from_loader('synthetic_db_start',loader=None))
exec(compile(text,source,'exec'),module.__dict__)
identity=(1,2,3,4); user=pwd.getpwnam('nobody'); info=data.stat()
result=subprocess.run(['/usr/lib/postgresql/18/bin/pg_controldata',str(data)],capture_output=True,text=True,check=True)
cluster_id=next(line.split(':',1)[1].strip() for line in result.stdout.splitlines() if line.startswith('Database system identifier:'))
account={'users':{'getprio-sandbox-db':user.pw_uid},'groups':{'getprio-sandbox-db':user.pw_gid}}
cluster={'dataDev':info.st_dev,'dataIno':info.st_ino,'clusterFingerprint':hashlib.sha256(cluster_id.encode()).hexdigest()}
setup=SimpleNamespace(DATA=data,CONTROLDATA=pathlib.Path('/usr/lib/postgresql/18/bin/pg_controldata'),
                      UNIT_SHA=hashlib.sha256(unitfile.read_bytes()).hexdigest(),
                      validate_receipts=lambda *_:(account,cluster,b'synthetic manifest'))
lock=work/'writer.lock';lock.touch(mode=0o600);pending=work/'operation.pending';pending.write_text('pending')
fd=os.open(lock,os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
def verify(handle):
    if os.fstat(handle).st_ino!=lock.stat().st_ino or not pending.exists(): raise ValueError('fixture lock changed')
    return identity
helper=SimpleNamespace(verify_lock=verify,ancestors=lambda _:None,file_sha256=lambda p,_:hashlib.sha256(p.read_bytes()).hexdigest())
def run(arguments,timeout=15):
    output=module.command(arguments,timeout)
    if arguments[:3]==['/usr/bin/systemctl','start','--job-mode=fail']:
        invocation=module.command(['/usr/bin/systemctl','show',unit,'--property=InvocationID','--value']).strip()
        if len(invocation)!=32: raise ValueError('uncertain fixture invocation')
        (work/'invocation').write_text(invocation)
    return output
try:
    module.run_locked(fd,setup,None,helper,run)
    if not pending.exists() or (work/'sentinel').read_text()!='synthetic production sentinel\n': raise AssertionError('sentinel or pending changed')
    print('PASS: synthetic dedicated DB started and verified; pending and production sentinel retained.')
finally: os.close(fd)

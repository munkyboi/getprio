#!/usr/bin/env python3
"""Install the verified isolated DB unit after cluster bootstrap; do not start it."""
import fcntl
import hashlib
import importlib.util
import os
import pathlib
import pwd
import re
import stat
import subprocess
import sys

ROOT=pathlib.Path('/var/www/getprio-sandbox')
CONTROL=pathlib.Path('/root/getprio-runtime-lock')
PRIVATE=pathlib.Path('/root/getprio-sandbox-provision')
DATA=pathlib.Path('/var/lib/getprio-sandbox/postgres')
UNIT=pathlib.Path('/etc/systemd/system/getprio-sandbox-db.service')
CONTROLDATA=pathlib.Path('/usr/lib/postgresql/16/bin/pg_controldata')
BOOTSTRAP_SHA='9025a274404f7b7d870f125556e6adbb969f4744f8aad2139ef06313f697c839'
UNIT_SHA='a8cbadffc4e095fbafa74af48da40b5c0733e3cc1f4e102d733877475c0bce97'


def load_bootstrap():
    path=ROOT/'scripts/getprio-sandbox-bootstrap.py'
    for parent in reversed((path.parent,*path.parent.parents)):
        item=os.lstat(parent)
        if not stat.S_ISDIR(item.st_mode) or item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe bootstrap path')
    before=os.lstat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_uid!=0 or before.st_mode&0o022 or before.st_nlink!=1: raise ValueError('unsafe bootstrap')
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd); raw=os.read(fd,1024*1024+1)
        if (opened.st_dev,opened.st_ino,opened.st_size)!=(before.st_dev,before.st_ino,before.st_size) or len(raw)!=opened.st_size or hashlib.sha256(raw).hexdigest()!=BOOTSTRAP_SHA:
            raise ValueError('bootstrap mismatch')
    finally: os.close(fd)
    module=importlib.util.module_from_spec(importlib.util.spec_from_loader('sandbox_bootstrap',loader=None));module.__file__=str(path)
    exec(compile(raw,str(path),'exec'),module.__dict__)
    return module


def validate_receipts(bootstrap,helper,identity):
    account=bootstrap.receipt(helper,'accounts-receipt.json',identity)
    cluster=bootstrap.receipt(helper,'cluster-init-receipt.json',identity)
    if (account['release']!=cluster['release'] or account['sourceDigest']!=cluster['sourceDigest'] or
            helper.closure_digest()!=account['sourceDigest']): raise ValueError('receipt mismatch')
    user=pwd.getpwnam('getprio-sandbox-db'); users=account.get('users',{}); groups=account.get('groups',{})
    if (type(users.get('getprio-sandbox-db')) is not int or type(groups.get('getprio-sandbox-db')) is not int or
            user.pw_uid<=0 or user.pw_gid<=0 or user.pw_uid!=users['getprio-sandbox-db'] or
            user.pw_gid!=groups['getprio-sandbox-db'] or cluster.get('serviceUid')!=user.pw_uid or cluster.get('serviceGid')!=user.pw_gid):
        raise ValueError('database account mismatch')
    data=os.lstat(DATA)
    if (not stat.S_ISDIR(data.st_mode) or data.st_uid!=user.pw_uid or data.st_gid!=user.pw_gid or
            stat.S_IMODE(data.st_mode)!=0o700 or (data.st_dev,data.st_ino)!=(cluster.get('dataDev'),cluster.get('dataIno')) or
            os.path.lexists(DATA/'postmaster.pid')): raise ValueError('database data mismatch')
    raw=helper.read_protected(PRIVATE/'cluster-init.json',16384,private=True)
    import json
    manifest=json.loads(raw)
    if (manifest.get('release')!=cluster['release'] or manifest.get('sourceDigest')!=cluster['sourceDigest'] or
            not re.fullmatch(r'[a-f0-9]{64}',manifest.get('controldataSha256','')) or
            helper.file_sha256(CONTROLDATA,256*1024*1024)!=manifest['controldataSha256']): raise ValueError('cluster manifest mismatch')
    result=subprocess.run([str(CONTROLDATA),str(DATA)],env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent','LC_ALL':'C'},
        stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15,check=True)
    match=re.search(rb'^Database system identifier:\s*([1-9]\d*)\s*$',result.stdout,re.MULTILINE|re.ASCII)
    if not match or hashlib.sha256(match.group(1)).hexdigest()!=cluster.get('clusterFingerprint'): raise ValueError('cluster fingerprint mismatch')
    return account,cluster,raw


def run(fd,bootstrap,helper):
    identity=helper.verify_lock(fd); evidence=validate_receipts(bootstrap,helper,identity)
    source=ROOT/'deploy/systemd/getprio-sandbox-db.service';helper.ancestors(source.parent);helper.ancestors(UNIT.parent)
    if helper.file_sha256(source,65536)!=UNIT_SHA: raise ValueError('unit mismatch')
    data=source.read_bytes()
    if hashlib.sha256(data).hexdigest()!=UNIT_SHA or os.path.lexists(UNIT): raise ValueError('unit unavailable')
    if helper.verify_lock(fd)!=identity or validate_receipts(bootstrap,helper,identity)!=evidence: raise ValueError('bootstrap changed')
    directory=os.open(UNIT.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        item=os.fstat(directory)
        if item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe unit directory')
        out=os.open(UNIT.name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory)
        try:
            os.fchmod(out,0o600); view=memoryview(data)
            while view:
                count=os.write(out,view)
                if count<=0: raise OSError('short write')
                view=view[count:]
            os.fsync(out)
        finally: os.close(out)
        os.fsync(directory)
    finally: os.close(directory)
    if helper.verify_lock(fd)!=identity or validate_receipts(bootstrap,helper,identity)!=evidence: raise ValueError('bootstrap changed')


def main():
    if os.geteuid()!=0 or not sys.flags.isolated or sys.argv[1:]!=['--writers-independently-frozen']:
        raise ValueError('isolated root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__))!=ROOT/'scripts/getprio-sandbox-db-setup.py': raise ValueError('invalid entrypoint')
    bootstrap=load_bootstrap();helper=bootstrap.load_operator('getprio-sandbox-provision-operator.py',bootstrap.HELPER_HASH)
    for path in (ROOT,CONTROL,PRIVATE,DATA.parent,CONTROLDATA.parent): helper.ancestors(path)
    helper.protected(CONTROL,True,private=True); helper.protected(PRIVATE,True,private=True)
    if hashlib.sha256(helper.read_protected(pathlib.Path('/etc/machine-id'),4096)).hexdigest()!=helper.MACHINE_SHA256: raise ValueError('host mismatch')
    fd=os.open(CONTROL/'writer.lock',os.O_RDWR|os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if helper.read_protected(CONTROL/'installation.complete',128,private=True)!=b'getprio-runtime-lock-v1\n' or os.path.lexists(CONTROL/'installation.pending'):
            raise ValueError('lock unavailable')
        run(fd,bootstrap,helper)
    finally: os.close(fd)


if __name__=='__main__':
    try: main()
    except Exception:
        print('Sandbox database unit setup refused; preserve pending state.',file=sys.stderr)
        sys.exit(1)

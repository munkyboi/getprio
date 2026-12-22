#!/usr/bin/env python3
"""Install sandbox unit and environment files new-only; never start services."""
import fcntl
import grp
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import stat
import sys
from urllib.parse import urlsplit

ROOT=pathlib.Path('/var/www/getprio-sandbox')
CONTROL=pathlib.Path('/root/getprio-runtime-lock')
MANIFEST=pathlib.Path('/root/getprio-sandbox-provision/service-environment.json')
UNITS=pathlib.Path('/etc/systemd/system')
ENVIRONMENT=pathlib.Path('/etc/getprio')
HELPER_SHA256='8594bc314dc817693caacd6c71101a489b6a10a428f60ee8323163565d6b41a4'
UNIT_HASHES={
 'getprio-sandbox-db.service':'a8cbadffc4e095fbafa74af48da40b5c0733e3cc1f4e102d733877475c0bce97',
 'getprio-sandbox-api.service':'4606a3e9e780187b9c65437abe52c7e4bdd0980d74f33318767afcf654b10e4d',
 'getprio-sandbox-control.service':'2fd3d61a3a447dac14ee977565b118f855182756f99eaba9e98742c21cf430d8',
 'getprio-sandbox-ingress.service':'a2881fb75f6356d3190809e1b44587dc37f3fcb60708425327d6df58194bd2e5',
 'getprio-sandbox.target':'a86fca7c5ce7c471edfa178764b2914156ba16b34965a7084bedfdf196303ffa',
 'getprio-sandbox-renewal.service':'eae0bfb4ec38ea5929d76d389404e9cd11763fca4d77b1f8605afc850aab6081',
 'getprio-sandbox-renewal.timer':'6177a6c9e1c86ced6ed2ae6ef1f0746b29aa2750ead96841eabdf38a984f9130'}
DB_UNIT='getprio-sandbox-db.service'
API_KEYS={'DATABASE_URL','JWT_SECRET','CSRF_SECRET','MFA_ENCRYPTION_SECRET','MFA_RECOVERY_PEPPER','DEVELOPER_API_KEY_PEPPER','SANDBOX_CONTROL_TOKEN'}
CONTROL_KEYS={'SANDBOX_CONTROL_DATABASE_URL','SANDBOX_CONTROL_TOKEN','DEVELOPER_API_KEY_PEPPER'}
SECRET_KEYS=('JWT_SECRET','CSRF_SECRET','MFA_ENCRYPTION_SECRET','MFA_RECOVERY_PEPPER','DEVELOPER_API_KEY_PEPPER')


def load_helper():
    path=ROOT/'scripts/getprio-sandbox-baseline-operator.py'
    for parent in reversed((path.parent,*path.parent.parents)):
        item=os.lstat(parent)
        if not stat.S_ISDIR(item.st_mode) or item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe helper path')
    before=os.lstat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_uid!=0 or before.st_mode&0o022 or before.st_nlink!=1: raise ValueError('unsafe helper')
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd); data=os.read(fd,1024*1024+1)
        if (opened.st_dev,opened.st_ino,opened.st_size)!=(before.st_dev,before.st_ino,before.st_size) or len(data)!=opened.st_size or hashlib.sha256(data).hexdigest()!=HELPER_SHA256:
            raise ValueError('helper mismatch')
    finally: os.close(fd)
    module=importlib.util.module_from_spec(importlib.util.spec_from_loader('sandbox_setup_helper',loader=None))
    exec(compile(data,str(path),'exec'),module.__dict__)
    return module


def local_url(value, *, sandbox):
    parsed=urlsplit(value)
    if (parsed.scheme not in ('postgres','postgresql') or parsed.hostname not in ('127.0.0.1','::1') or
            not parsed.username or not parsed.password or parsed.query or parsed.fragment or not parsed.path or parsed.path=='/'):
        raise ValueError('invalid database endpoint')
    if sandbox and (parsed.port!=55432 or parsed.username!='getprio_sandbox_login' or parsed.path!='/getprio_sandbox'):
        raise ValueError('invalid sandbox database')
    if not sandbox and parsed.port==55432: raise ValueError('invalid control database')


def parse_environment(raw,group):
    value=json.loads(raw)
    if not isinstance(value,dict) or set(value)!={'release','sourceDigest','api','control'}: raise ValueError('invalid manifest')
    api=value['api']; control=value['control']
    if not isinstance(api,dict) or set(api)!=API_KEYS or not isinstance(control,dict) or set(control)!=CONTROL_KEYS:
        raise ValueError('invalid environment')
    if not all(isinstance(x,str) and x and len(x)<=8192 and not any(ord(c)<32 or ord(c)==127 for c in x) for x in [*api.values(),*control.values()]):
        raise ValueError('invalid environment value')
    if (not isinstance(value['release'],str) or not isinstance(value['sourceDigest'],str) or
            not re.fullmatch(r'[a-f0-9]{40}',value['release']) or not re.fullmatch(r'[a-f0-9]{64}',value['sourceDigest'])): raise ValueError('invalid release')
    local_url(api['DATABASE_URL'],sandbox=True); local_url(control['SANDBOX_CONTROL_DATABASE_URL'],sandbox=False)
    secrets=[api[k] for k in SECRET_KEYS]
    if any(len(x.strip())<32 for x in secrets) or len(set(secrets))!=len(secrets) or control['DEVELOPER_API_KEY_PEPPER'] in secrets:
        raise ValueError('unsafe secrets')
    if (len(control['DEVELOPER_API_KEY_PEPPER'].strip())<32 or api['SANDBOX_CONTROL_TOKEN']!=control['SANDBOX_CONTROL_TOKEN'] or
            not re.fullmatch(r'[A-Za-z0-9_-]{43,256}',api['SANDBOX_CONTROL_TOKEN']) or type(group) is not int or group<=0): raise ValueError('invalid control identity')
    api={**api,'SANDBOX_ISOLATED_RUNTIME':'true','NODE_ENV':'production','API_ENVIRONMENT':'sandbox',
         'DEVELOPER_WEBHOOK_DISPATCH_ENABLED':'false','SANDBOX_KEY_SOCKET_PATH':'/run/getprio-sandbox-control/sandbox-key.sock'}
    control={**control,'SANDBOX_CONTROL_SOCKET_DIR':'/run/getprio-sandbox-control','SANDBOX_CONTROL_GROUP_ID':str(group),
             'SANDBOX_CONTROL_RELEASE':value['release']}
    def encode(values):
        return ''.join(f'{key}="{values[key].replace(chr(92),chr(92)*2).replace(chr(34),chr(92)+chr(34))}"\n' for key in sorted(values)).encode()
    return value,encode(api),encode(control)


def validate_accounts(raw):
    value=json.loads(raw); users=value['users']; groups=value['groups']
    mapping={'getprio-sandbox-db':'getprio-sandbox-db','getprio-sandbox':'getprio-sandbox-control',
             'getprio-sandbox-control':'getprio-sandbox-control','getprio-sandbox-ingress':'getprio-sandbox-web'}
    for user,group in mapping.items():
        account=pwd.getpwnam(user); entry=grp.getgrnam(group)
        if (type(users.get(user)) is not int or type(groups.get(group)) is not int or account.pw_uid!=users[user] or
                account.pw_gid!=groups[group] or entry.gr_gid!=groups[group] or min(account.pw_uid,entry.gr_gid)<=0): raise ValueError('account mismatch')
        if any(user in item.gr_mem and item.gr_gid!=entry.gr_gid for item in grp.getgrall()): raise ValueError('unexpected supplementary group')
    if len({users[user] for user in mapping})!=len(mapping) or len({groups[group] for group in set(mapping.values())})!=3:
        raise ValueError('account identities collide')


def write_new(directory,name,data,mode):
    fd=os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        item=os.fstat(fd)
        if item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe destination')
        out=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode,dir_fd=fd)
        try:
            os.fchmod(out,mode); remaining=memoryview(data)
            while remaining:
                count=os.write(out,remaining)
                if count<=0: raise OSError('short write')
                remaining=remaining[count:]
            os.fsync(out)
        finally: os.close(out)
        os.fsync(fd)
    finally: os.close(fd)


def create_key_directory(group):
    parent=os.open(ENVIRONMENT,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        item=os.fstat(parent)
        if item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe destination')
        os.mkdir('sandbox-key-authority',0o750,dir_fd=parent)
        directory=os.open('sandbox-key-authority',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
        try:
            os.fchown(directory,0,group); os.fchmod(directory,0o750)
            info=os.fstat(directory)
            if info.st_uid!=0 or info.st_gid!=group or stat.S_IMODE(info.st_mode)!=0o750: raise ValueError('unsafe key directory')
            os.fsync(directory)
        finally: os.close(directory)
        os.fsync(parent)
    finally: os.close(parent)


def checked_units(helper):
    units={}
    for name,digest in UNIT_HASHES.items():
        path=ROOT/'deploy/systemd'/name; helper.ancestors(path.parent); data=helper.pinned_file_digest(path)
        if data!=digest: raise ValueError('unit mismatch')
        units[name]=path.read_bytes()
        if hashlib.sha256(units[name]).hexdigest()!=digest: raise ValueError('unit changed')
    helper.ancestors(UNITS); helper.ancestors(ENVIRONMENT)
    installed=UNITS/DB_UNIT
    if helper.pinned_file_digest(installed)!=UNIT_HASHES[DB_UNIT]: raise ValueError('sandbox database unit mismatch')
    del units[DB_UNIT]
    return units


def run(fd,helper):
    bridge=helper.load_bridge_helper(); identity=bridge.verify_lock(fd)
    recovery=helper.load_pinned_helper(helper.RECOVERY_HELPER,helper.RECOVERY_HELPER_SHA256)
    credentials_raw=helper.read_private(helper.CREDENTIALS,16384); credentials=json.loads(credentials_raw)
    linked=helper.linked_receipts(bridge,recovery,credentials,identity)
    raw=helper.read_private(MANIFEST,65536); value,api,control=parse_environment(raw,linked[4])
    if (value['release']!=credentials['release'] or value['sourceDigest']!=credentials['sourceDigest'] or
            helper.closure_digest()!=value['sourceDigest']): raise ValueError('source mismatch')
    validate_accounts(linked[2]); units=checked_units(helper)
    for directory,name in [(UNITS,key) for key in units]+[(ENVIRONMENT,'sandbox-api.env'),(ENVIRONMENT,'sandbox-control.env'),(ENVIRONMENT,'sandbox-key-authority')]:
        if os.path.lexists(directory/name): raise ValueError('destination exists')
    if (bridge.verify_lock(fd)!=identity or helper.linked_receipts(bridge,recovery,credentials,identity)!=linked or
            helper.read_private(MANIFEST,65536)!=raw or helper.read_private(helper.CREDENTIALS,16384)!=credentials_raw): raise ValueError('setup changed')
    for name,data in units.items(): write_new(UNITS,name,data,0o644)
    write_new(ENVIRONMENT,'sandbox-api.env',api,0o600); write_new(ENVIRONMENT,'sandbox-control.env',control,0o600)
    create_key_directory(linked[4])
    if (bridge.verify_lock(fd)!=identity or helper.closure_digest()!=value['sourceDigest'] or
            helper.linked_receipts(bridge,recovery,credentials,identity)!=linked or helper.read_private(MANIFEST,65536)!=raw or
            helper.read_private(helper.CREDENTIALS,16384)!=credentials_raw): raise ValueError('setup changed')


def main():
    if os.geteuid()!=0 or not sys.flags.isolated or sys.argv[1:]!=['--writers-independently-frozen']:
        raise ValueError('isolated root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__))!=ROOT/'scripts/getprio-sandbox-service-setup.py': raise ValueError('invalid entrypoint')
    helper=load_helper()
    for path in (ROOT,CONTROL,MANIFEST.parent,helper.CREDENTIALS.parent): helper.ancestors(path)
    helper.protected(CONTROL,True,private=True); helper.protected(MANIFEST.parent,True,private=True)
    helper.protected('/etc/machine-id',False)
    if hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()!=helper.MACHINE_SHA256: raise ValueError('host mismatch')
    fd=os.open(CONTROL/'writer.lock',os.O_RDWR|os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if helper.read_private(CONTROL/'installation.complete',128)!=b'getprio-runtime-lock-v1\n' or os.path.lexists(CONTROL/'installation.pending'):
            raise ValueError('lock unavailable')
        run(fd,helper)
    finally: os.close(fd)


if __name__=='__main__':
    try: main()
    except Exception:
        print('Sandbox service setup refused; preserve pending state.',file=sys.stderr)
        sys.exit(1)

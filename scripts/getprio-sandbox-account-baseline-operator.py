#!/usr/bin/env python3
"""Held operator: measure and publish account authority under an existing lock."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import secrets
import stat
import subprocess
import sys
import time

ROOT = pathlib.Path('/var/www/getprio-sandbox')
CONTROL = pathlib.Path('/root/getprio-runtime-lock')
BASELINE = pathlib.Path('/etc/getprio/sandbox-isolation-baseline.json')
DESTINATION = pathlib.Path('/etc/getprio/sandbox-account-authority-role.json')
CONFIG = pathlib.Path('/root/getprio-sandbox-baseline/account-credentials.json')
HELPER = ROOT/'scripts/getprio-sandbox-baseline-operator.py'
HELPER_SHA256 = '8594bc314dc817693caacd6c71101a489b6a10a428f60ee8323163565d6b41a4'
JS = r'''const M=require('node:module'),p=require('node:path');
const allowed=['backend','scripts','node_modules'].map(x=>p.resolve(process.cwd(),x)),resolve=M._resolveFilename;
M._resolveFilename=function(...a){const x=resolve.apply(this,a);if(typeof x!=='string')throw Error();
if(x.startsWith('node:')||M.builtinModules.includes(x))return x;
if(!p.isAbsolute(x)||!allowed.some(d=>x.startsWith(d+p.sep)))throw Error();return x};
const req=M.createRequire(p.resolve('backend/package.json'));const {Client}=req('pg');
const {createPrimaryClientFactory}=require('./backend/src/services/sandboxKeyControlPlane');
const {measureSandboxAccountBaseline}=require('./backend/src/services/sandboxAccountBaselineMeasurement');let s='';
process.stdin.on('data',x=>s+=x);process.stdin.on('end',async()=>{try{const v=JSON.parse(s);
v.createClient=createPrimaryClientFactory({connectionString:v.accountUrl,Client});delete v.accountUrl;
process.stdout.write(await measureSandboxAccountBaseline(v),()=>process.exit(0))}catch{process.exit(1)}})'''


def load_helper():
    for directory in reversed((HELPER.parent,*HELPER.parent.parents)):
        item=os.lstat(directory)
        if not stat.S_ISDIR(item.st_mode) or item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe helper directory')
    info = os.lstat(HELPER)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > 1024*1024:
        raise ValueError('unsafe helper')
    fd = os.open(HELPER,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd); data=os.read(fd,1024*1024+1)
        if (opened.st_dev,opened.st_ino,opened.st_size)!=(info.st_dev,info.st_ino,info.st_size) or len(data)!=opened.st_size or hashlib.sha256(data).hexdigest()!=HELPER_SHA256:
            raise ValueError('helper changed')
    finally: os.close(fd)
    module=importlib.util.module_from_spec(importlib.util.spec_from_loader('account_baseline_helper',loader=None))
    exec(compile(data,str(HELPER),'exec'),module.__dict__)
    return module


def read_baseline(helper):
    before=helper.protected(BASELINE,False)
    fd=os.open(BASELINE,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd); data=os.read(fd,4097); after=os.fstat(fd)
        identity=lambda x:(x.st_dev,x.st_ino,x.st_size,x.st_mtime_ns,x.st_ctime_ns)
        if identity(before)!=identity(opened) or identity(opened)!=identity(after) or len(data)!=opened.st_size or len(data)>4096:
            raise ValueError('baseline changed')
        return data
    finally: os.close(fd)


def validate_account(raw, base, fingerprint, now):
    if len(raw)>1024: raise ValueError('invalid account baseline')
    value=json.loads(raw)
    if (not isinstance(value,dict) or set(value)!={'version','release','roleId','issuedAt','expiresAt'} or
            json.dumps(value,separators=(',',':')).encode()!=raw or type(value['version']) is not int or value['version']!=1 or
            value['release']!=base['release'] or not isinstance(value['roleId'],str) or not re.fullmatch(r'[1-9][0-9]*',value['roleId']) or
            type(value['issuedAt']) is not int or type(value['expiresAt']) is not int or value['issuedAt']>now or
            value['expiresAt']<=now or value['expiresAt']>base['expiresAt'] or value['expiresAt']-value['issuedAt']>900000 or
            hashlib.sha256((base['productionClusterId']+':'+value['roleId']).encode()).hexdigest()!=fingerprint):
        raise ValueError('invalid account baseline')


def publish(directory, raw, group, helper):
    fd=os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    name=DESTINATION.name; temp='.account-baseline-'+secrets.token_hex(16)
    try:
        info=os.fstat(fd)
        if info.st_uid!=0 or info.st_mode&0o022: raise ValueError('unsafe destination')
        try: old=os.stat(name,dir_fd=fd,follow_symlinks=False)
        except FileNotFoundError: old=None
        if old is not None and (not stat.S_ISREG(old.st_mode) or old.st_uid!=0 or old.st_nlink!=1 or old.st_mode&0o022 or old.st_size>1024):
            raise ValueError('unsafe old baseline')
        backup=None
        if old is not None:
            backup='.account-baseline-auto-backup-'+secrets.token_hex(16)
            os.link(name,backup,src_dir_fd=fd,dst_dir_fd=fd,follow_symlinks=False)
            copied=os.stat(backup,dir_fd=fd,follow_symlinks=False)
            if (copied.st_dev,copied.st_ino)!=(old.st_dev,old.st_ino): raise ValueError('old baseline changed')
            os.fsync(fd)
        file=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=fd)
        try:
            remaining=memoryview(raw)
            while remaining:
                count=os.write(file,remaining)
                if count<=0: raise OSError('short write')
                remaining=remaining[count:]
            os.fchown(file,-1,group); os.fchmod(file,0o640)
            current=os.fstat(file)
            if current.st_gid!=group or stat.S_IMODE(current.st_mode)!=0o640: raise ValueError('invalid baseline access')
            os.fsync(file)
        finally: os.close(file)
        os.replace(temp,name,src_dir_fd=fd,dst_dir_fd=fd); os.fsync(fd)
        if backup is not None: helper.prune_backups(fd,'.account-baseline-auto-backup-',0,1024,backup)
    finally: os.close(fd)


def run_locked(fd,helper,renewal):
    if helper.read_private(CONTROL/'installation.complete',128)!=b'getprio-runtime-lock-v1\n' or os.path.lexists(CONTROL/'installation.pending'):
        raise ValueError('lock unavailable')
    bridge=helper.load_bridge_helper(); identity=bridge.verify_lock(fd)
    receipt_identity=renewal[0] if renewal is not None else identity
    if renewal is not None and renewal[1]()!=identity: raise ValueError('renewal changed')
    recovery=helper.load_pinned_helper(helper.RECOVERY_HELPER,helper.RECOVERY_HELPER_SHA256)
    credentials_raw=helper.read_private(helper.CREDENTIALS,16384); credentials=json.loads(credentials_raw)
    config_raw=helper.read_private(CONFIG,16384); config=json.loads(config_raw)
    if (not isinstance(config,dict) or set(config)!={'accountUrl','roleFingerprint','release','sourceDigest'} or
            not all(isinstance(v,str) and v for v in config.values()) or not re.fullmatch(r'[a-f0-9]{64}',config['roleFingerprint']) or
            config['release']!=credentials.get('release') or config['sourceDigest']!=credentials.get('sourceDigest') or
            helper.closure_digest()!=config['sourceDigest']): raise ValueError('invalid configuration')
    helper.protected(helper.NODE,False)
    if hashlib.sha256(pathlib.Path(helper.NODE).read_bytes()).hexdigest()!=helper.NODE_SHA256: raise ValueError('node mismatch')
    linked=helper.linked_receipts(bridge,recovery,credentials,receipt_identity)
    raw=read_baseline(helper); helper.validate_result(raw,config['release'],int(time.time()*1000),credentials); base=json.loads(raw)
    request={'accountUrl':config['accountUrl'],'base':base,'databaseFingerprint':helper.PRODUCTION_DB,
             'roleFingerprint':config['roleFingerprint'],'release':config['release']}
    result=subprocess.run([helper.NODE,'-e',JS],cwd=ROOT,env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},
        input=json.dumps(request).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30,check=True,pass_fds=(fd,))
    validate_account(result.stdout,base,config['roleFingerprint'],int(time.time()*1000))
    if (bridge.verify_lock(fd)!=identity or helper.linked_receipts(bridge,recovery,credentials,receipt_identity)!=linked or
            (renewal is not None and renewal[1]()!=identity) or
            helper.read_private(helper.CREDENTIALS,16384)!=credentials_raw or helper.read_private(CONFIG,16384)!=config_raw or
            helper.closure_digest()!=config['sourceDigest'] or read_baseline(helper)!=raw): raise ValueError('state changed')
    publish(DESTINATION.parent,result.stdout,linked[4],helper)
    if bridge.verify_lock(fd)!=identity or (renewal is not None and renewal[1]()!=identity): raise ValueError('lock changed')


def main(inherited_lock=None, renewal=None):
    if os.geteuid()!=0 or sys.argv[1:]!=['--writers-independently-frozen','--existing-pending']:
        raise ValueError('freeze and pending required')
    if inherited_lock is not None and (type(inherited_lock) is not int or inherited_lock < 0): raise ValueError('invalid inherited lock')
    if renewal is not None and (inherited_lock is None or not isinstance(renewal,tuple) or len(renewal)!=2 or not callable(renewal[1])):
        raise ValueError('invalid renewal context')
    helper=load_helper()
    for path in (ROOT,CONTROL,CONFIG.parent,BASELINE.parent,pathlib.Path('/usr/bin')): helper.ancestors(path)
    helper.protected('/etc/machine-id',False)
    if hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()!=helper.MACHINE_SHA256: raise ValueError('host mismatch')
    helper.protected(CONTROL,True,private=True); helper.protected(CONFIG.parent,True,private=True)
    fd=os.open(CONTROL/'writer.lock',os.O_RDWR|os.O_NOFOLLOW) if inherited_lock is None else os.dup(inherited_lock)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        run_locked(fd,helper,renewal)
    finally: os.close(fd)


if __name__=='__main__':
    print('Sandbox account baseline is held until a trusted launcher is installed.',file=sys.stderr)
    sys.exit(1)

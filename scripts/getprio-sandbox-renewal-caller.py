#!/usr/bin/env python3
"""Fixed sandbox renewal entry; requires an independently verified writer freeze."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import sys
import time

ROOT=pathlib.Path('/var/www/getprio-sandbox')
CONTROL=pathlib.Path('/root/getprio-runtime-lock')
MODULES={
    'baseline':('getprio-sandbox-baseline-operator.py','8594bc314dc817693caacd6c71101a489b6a10a428f60ee8323163565d6b41a4'),
    'account':('getprio-sandbox-account-baseline-operator.py','719cb7552283c81c7b971cc37420b71ef346bcfb7a53678baa08147fe1bad8a3'),
    'key':('getprio-sandbox-key-baseline-operator.py','63d42c77aefe77daf550d0ee7fff7c0dec136e2ef71237f834d32e32665451b2'),
    'pair':('sandbox-baseline-pair.py','bac537d5cfec54f273d7eeb9929a32c9881d3e50a44b186cb289ad8b236a27ff'),
    'checkpoint':('sandbox-completion-checkpoint.py','d9e70acc60b45768f16b9571f4dee9ae1ce461adbccbc6b13c6a5779d68a77e0'),
    'guard':('sandbox-rebind-guard.py','fd911138f28e4e0a730efd430324abc01b78426715ff8071999d361405e11840')}


def load(name):
    filename,digest=MODULES[name]; path=ROOT/'scripts'/filename
    for parent in reversed((path.parent,*path.parent.parents)):
        item=os.lstat(parent)
        if not stat.S_ISDIR(item.st_mode) or item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe module directory')
    before=os.lstat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_uid!=0 or before.st_mode&0o022 or before.st_nlink!=1 or before.st_size>1024*1024:
        raise ValueError('unsafe module')
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd); raw=os.read(fd,1024*1024+1)
        if (opened.st_dev,opened.st_ino,opened.st_size)!=(before.st_dev,before.st_ino,before.st_size) or len(raw)!=opened.st_size or hashlib.sha256(raw).hexdigest()!=digest:
            raise ValueError('module mismatch')
    finally: os.close(fd)
    module=importlib.util.module_from_spec(importlib.util.spec_from_loader(name,loader=None)); module.__file__=str(path)
    exec(compile(raw,str(path),'exec'),module.__dict__)
    return module


def lock_only(fd,helper):
    opened=os.fstat(fd); named=helper.protected(CONTROL/'writer.lock',False,private=True)
    if (opened.st_dev,opened.st_ino)!=(named.st_dev,named.st_ino): raise ValueError('lock changed')
    info=pathlib.Path('/proc/self/fdinfo',str(fd)).read_text(encoding='ascii')
    if not re.search(r'^lock:\s*\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+',info,re.MULTILINE): raise ValueError('lock not held')
    return opened.st_dev,opened.st_ino


def read_role(helper,path):
    before=helper.protected(path,False); fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd); raw=os.read(fd,1025); after=os.fstat(fd)
        identity=lambda x:(x.st_dev,x.st_ino,x.st_size,x.st_mtime_ns,x.st_ctime_ns)
        if identity(before)!=identity(opened) or identity(opened)!=identity(after) or len(raw)!=opened.st_size or len(raw)>1024: raise ValueError('role baseline changed')
        return raw
    finally: os.close(fd)


def evidence_for(helper,bridge,recovery,credentials,old_identity):
    provision,raw,accounts,runtime,_=helper.linked_receipts(bridge,recovery,credentials,old_identity)
    return {'version':1,'release':provision['release'],'sourceDigest':provision['sourceDigest'],
            'markerDev':old_identity[2],'markerIno':old_identity[3],
            'receipts':{'provision':hashlib.sha256(raw).hexdigest(),'accounts':hashlib.sha256(accounts).hexdigest(),
                        'runtime':hashlib.sha256(runtime).hexdigest()}}


def prepare(fd,modules,helper,bridge,recovery,credentials,accept_old):
    checkpoint=modules['checkpoint']
    if os.path.lexists(CONTROL/'operation.pending'):
        current=bridge.verify_lock(fd)
        marker_raw=helper.read_private(CONTROL/'operation.pending',4096)
        if marker_raw.startswith(checkpoint.RENEWAL_PREFIX):
            token=marker_raw[len(checkpoint.RENEWAL_PREFIX):]
            if not re.fullmatch(rb'[a-f0-9]{64}\n',token): raise ValueError('invalid interrupted renewal')
            operation_id=token[:-1].decode('ascii')
            raw=helper.read_private(CONTROL/checkpoint.CHECKPOINT,4096); evidence=json.loads(raw)
            if checkpoint.canonical(evidence)!=raw or not accept_old(evidence): raise ValueError('invalid renewal checkpoint')
            renewal=modules['guard'].bind(helper,bridge,recovery,checkpoint,fd,evidence,credentials,operation_id)
            verify=lambda _handle:renewal[1]()
        else:
            evidence=evidence_for(helper,bridge,recovery,credentials,current); renewal=None; operation_id=None
            verify=lambda handle:bridge.verify_lock(handle)
    else:
        evidence,marker=checkpoint.begin(fd,CONTROL,lambda handle:lock_only(handle,helper),accept_old)
        operation_id=marker[2]
        renewal=modules['guard'].bind(helper,bridge,recovery,checkpoint,fd,evidence,credentials,operation_id)
        verify=lambda _handle:renewal[1]()
    return evidence, renewal, operation_id, verify


def run(fd,modules,authorize_completion=None):
    helper=modules['baseline']; account=modules['account']; key=modules['key']; checkpoint=modules['checkpoint']
    bridge=helper.load_bridge_helper(); recovery=helper.load_pinned_helper(helper.RECOVERY_HELPER,helper.RECOVERY_HELPER_SHA256)
    credentials_raw=helper.read_private(helper.CREDENTIALS,16384); credentials=json.loads(credentials_raw)
    config_raw=helper.read_private(account.CONFIG,16384); config=json.loads(config_raw)
    key_config_raw=helper.read_private(key.CONFIG,16384); key_config=json.loads(key_config_raw)
    if (not isinstance(config,dict) or set(config)!={'accountUrl','roleFingerprint','release','sourceDigest'} or
            config['release']!=credentials.get('release') or config['sourceDigest']!=credentials.get('sourceDigest') or
            not isinstance(key_config,dict) or set(key_config)!={'accountUrl','roleFingerprint','release','sourceDigest'} or
            key_config['release']!=config['release'] or key_config['sourceDigest']!=config['sourceDigest'] or
            key_config['roleFingerprint']==config['roleFingerprint'] or
            helper.closure_digest()!=config['sourceDigest']): raise ValueError('configuration mismatch')
    def stable():
        return (helper.read_private(helper.CREDENTIALS,16384)==credentials_raw and
                helper.read_private(account.CONFIG,16384)==config_raw and helper.read_private(key.CONFIG,16384)==key_config_raw and
                helper.closure_digest()==config['sourceDigest'])
    def accept_old(value):
        current=lock_only(fd,helper); old=(*current,value['markerDev'],value['markerIno'])
        return stable() and evidence_for(helper,bridge,recovery,credentials,old)==value
    evidence, renewal, operation_id, verify = prepare(fd,modules,helper,bridge,recovery,credentials,accept_old)
    modules['pair'].publish_pair(fd,helper,account,verify,renewal)
    key_renewal=renewal if renewal is not None else (bridge.verify_lock(fd),lambda:bridge.verify_lock(fd))
    key.main(fd,key_renewal)
    def accept_complete(value):
        if not accept_old(value): return False
        raw=account.read_baseline(helper); helper.validate_result(raw,config['release'],int(time.time()*1000),credentials)
        account.validate_account(read_role(helper,account.DESTINATION),json.loads(raw),config['roleFingerprint'],int(time.time()*1000))
        account.validate_account(read_role(helper,key.DESTINATION),json.loads(raw),key_config['roleFingerprint'],int(time.time()*1000))
        return renewal is None or bool(renewal[1]())
    # The existing recovery child explicitly reports safeToClear=false. A
    # separately authenticated audit must authorize clearing this marker.
    if not callable(authorize_completion) or authorize_completion(fd,evidence,renewal) is not True:
        raise ValueError('sandbox recovery completion remains unverified')
    checkpoint.complete(fd,CONTROL,verify,accept_complete,evidence,operation_id=operation_id)


def main():
    if os.geteuid()!=0 or not sys.flags.isolated or sys.argv[1:]!=['--writers-independently-frozen','--existing-pending']:
        raise ValueError('isolated root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__))!=ROOT/'scripts/getprio-sandbox-renewal-caller.py': raise ValueError('invalid entrypoint')
    modules={name:load(name) for name in MODULES}; helper=modules['baseline']
    for directory in (ROOT,CONTROL,helper.CREDENTIALS.parent,modules['account'].CONFIG.parent,modules['key'].CONFIG.parent,helper.DESTINATION.parent): helper.ancestors(directory)
    helper.protected(CONTROL,True,private=True)
    helper.protected('/etc/machine-id',False)
    if hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()!=helper.MACHINE_SHA256: raise ValueError('host mismatch')
    fd=os.open(CONTROL/'writer.lock',os.O_RDWR|os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); lock_only(fd,helper)
        if helper.read_private(CONTROL/'installation.complete',128)!=b'getprio-runtime-lock-v1\n' or os.path.lexists(CONTROL/'installation.pending'):
            raise ValueError('lock unavailable')
        run(fd,modules)
    finally: os.close(fd)


if __name__=='__main__':
    try: main()
    except Exception:
        print('Sandbox renewal refused; inspect pending state.',file=sys.stderr)
        sys.exit(1)

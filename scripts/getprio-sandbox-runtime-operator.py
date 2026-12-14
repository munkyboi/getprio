#!/usr/bin/env python3
"""Verify separate sandbox provisioning, then create its new runtime login.

The trusted caller must independently freeze writers and authenticate host and
source. This operator retains pending state and does not start any service.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import subprocess
import sys

ROOT = pathlib.Path('/var/www/getprio-sandbox')
RECOVERY = ROOT / 'scripts/getprio-sandbox-recovery-operator.py'
RECOVERY_HASH = '9098386e33a6e0ce6c77aa55eab9286e0723f54db9e990d69bb35df4066fd002'
RUNTIME_MANIFEST = pathlib.Path('/root/getprio-sandbox-provision/runtime-login.json')
CHILD = ROOT / 'scripts/getprio-sandbox-runtime-child.cjs'


def load_recovery():
    info = os.lstat(RECOVERY)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1:
        raise ValueError('Unsafe recovery helper')
    fd = os.open(RECOVERY, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev,opened.st_ino,opened.st_size) != (info.st_dev,info.st_ino,info.st_size) or opened.st_size > 1024*1024:
            raise ValueError('Recovery helper changed')
        data = os.read(fd,opened.st_size+1)
        if len(data) != opened.st_size or hashlib.sha256(data).hexdigest() != RECOVERY_HASH: raise ValueError('Recovery helper mismatch')
    finally: os.close(fd)
    spec = importlib.util.spec_from_loader('sandbox_recovery_helper',loader=None)
    module = importlib.util.module_from_spec(spec)
    exec(compile(data,str(RECOVERY),'exec'),module.__dict__)
    return module


def runtime_manifest(raw, provision):
    def unique(pairs):
        result = {}
        for key,value in pairs:
            if key in result: raise ValueError('Duplicate runtime manifest key')
            result[key] = value
        return result
    value = json.loads(raw,object_pairs_hook=unique)
    if (not isinstance(value,dict) or set(value) != {'release','sourceDigest','loginPassword'} or
            value['release'] != provision['release'] or value['sourceDigest'] != provision['sourceDigest'] or
            not isinstance(value['loginPassword'],str) or not re.fullmatch(r'[A-Za-z0-9_-]{43,128}',value['loginPassword'])):
        raise ValueError('Invalid runtime manifest')
    return value


def verify_unchanged(helper, fd, identity, recovery, provision, receipt_path, receipt_raw, runtime_raw):
    if (helper.verify_lock(fd)!=identity or helper.closure_digest()!=provision['sourceDigest'] or
            helper.read_protected(receipt_path,4096,private=True)!=receipt_raw or
            helper.read_protected(RUNTIME_MANIFEST,8192,private=True)!=runtime_raw or recovery.load_manifest(helper)!=provision):
        raise ValueError('Runtime preflight changed')


def main():
    if os.geteuid() != 0 or not sys.flags.isolated or sys.argv[1:] != ['--writers-independently-frozen']:
        raise ValueError('Isolated root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__)) != ROOT/'scripts/getprio-sandbox-runtime-operator.py': raise ValueError('Invalid operator')
    recovery=load_recovery(); helper=recovery.load_helper()
    for directory in (ROOT,helper.LOCK.parent,helper.MANIFEST.parent,helper.NODE.parent): helper.ancestors(directory)
    helper.protected(helper.LOCK.parent,True,private=True); helper.protected(helper.MANIFEST.parent,True,private=True)
    fd=os.open(helper.LOCK,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        identity=helper.verify_lock(fd)
        if (helper.read_protected(helper.LOCK.parent/'installation.complete',128,private=True)!=b'getprio-runtime-lock-v1\n' or
                os.path.lexists(helper.LOCK.parent/'installation.pending')): raise ValueError('Lock installation incomplete')
        if (hashlib.sha256(helper.read_protected(pathlib.Path('/etc/machine-id'),4096)).hexdigest()!=helper.MACHINE_SHA256 or
                helper.file_sha256(helper.NODE,256*1024*1024)!=helper.NODE_SHA256): raise ValueError('Host identity mismatch')
        provision=recovery.load_manifest(helper)
        if provision.get('clusterMode') != 'separate': raise ValueError('Separate cluster required')
        receipt_path=helper.MANIFEST.parent/'provision-receipt.json'
        before=helper.read_protected(receipt_path,4096,private=True)
        receipt=recovery.parse_receipt(before,provision,identity,helper)
        runtime_raw=helper.read_protected(RUNTIME_MANIFEST,8192,private=True)
        runtime=runtime_manifest(runtime_raw,provision)
        output_path=helper.MANIFEST.parent/'runtime-login-receipt.json'
        if os.path.lexists(output_path) or helper.closure_digest()!=provision['sourceDigest'] or helper.verify_lock(fd)!=identity:
            raise ValueError('Runtime preflight changed')
        common={'adminUrl':provision['adminUrl'],'productionUrl':provision['productionUrl'],'receipt':receipt}
        options={'cwd':ROOT,'env':{'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},'stdout':subprocess.PIPE,
                 'stderr':subprocess.DEVNULL,'timeout':100,'check':True,'pass_fds':(fd,)}
        with helper.bridge_context(fd,identity):
            verified=subprocess.run([str(helper.NODE),str(recovery.CHILD)],input=json.dumps(common).encode(),**options)
            if verified.stdout!=b'verified-hold': raise ValueError('Sandbox recovery verification failed')
            verify_unchanged(helper,fd,identity,recovery,provision,receipt_path,before,runtime_raw)
            result=subprocess.run([str(helper.NODE),str(CHILD)],input=json.dumps({**common,'loginPassword':runtime['loginPassword']}).encode(),**options)
        evidence=json.loads(result.stdout)
        if (not isinstance(evidence,dict) or set(evidence)!={'loginRoleId'} or not isinstance(evidence['loginRoleId'],str) or
                not re.fullmatch(r'[1-9]\d*',evidence['loginRoleId'],flags=re.ASCII)):
            raise ValueError('Runtime outcome requires review')
        verify_unchanged(helper,fd,identity,recovery,provision,receipt_path,before,runtime_raw)
        helper.publish_receipt(output_path,{'version':1,'release':provision['release'],'sourceDigest':provision['sourceDigest'],
            'sandboxClusterFingerprint':receipt['sandboxClusterFingerprint'],'runtimeId':receipt['runtimeId'],'loginRoleId':evidence['loginRoleId'],
            'markerDev':identity[2],'markerIno':identity[3]})
        if helper.verify_lock(fd)!=identity: raise ValueError('Runtime outcome requires review')
        print('Sandbox runtime login created; pending state remains for independent review.')
        return 75
    finally: os.close(fd)


if __name__ == '__main__':
    try: sys.exit(main())
    except Exception:
        print('Sandbox runtime login unavailable; preserve pending state.',file=sys.stderr)
        sys.exit(75)

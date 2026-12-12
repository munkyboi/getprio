#!/usr/bin/env python3
"""Verify a pending sandbox provisioning receipt; always retain pending state.

Invoke only via a separately authenticated, isolated Python launcher, after an
independent writer freeze. This does not establish host or egress readiness.
"""
import fcntl
import contextlib
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
from urllib.parse import urlsplit

ROOT = pathlib.Path('/var/www/getprio-sandbox')
HELPER = ROOT / 'scripts/getprio-sandbox-provision-operator.py'
HELPER_HASH = 'c28320da4259733d03dc69765ee0e727eaa53937663446a0db6221ff2d7ad869'
CHILD = ROOT / 'scripts/getprio-sandbox-recovery-child.cjs'
UNSAFE_HELPER = 'Unsafe helper'
INVALID_RECEIPT = 'Invalid receipt'


def load_helper():
    info = os.lstat(HELPER)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1:
        raise ValueError(UNSAFE_HELPER)
    fd = os.open(HELPER, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev,opened.st_ino,opened.st_size) != (info.st_dev,info.st_ino,info.st_size) or info.st_size > 65536:
            raise ValueError(UNSAFE_HELPER)
        data = os.read(fd,65537)
        if len(data) != info.st_size or hashlib.sha256(data).hexdigest() != HELPER_HASH: raise ValueError(UNSAFE_HELPER)
    finally: os.close(fd)
    spec = importlib.util.spec_from_loader('sandbox_provision_helper',loader=None)
    module = importlib.util.module_from_spec(spec)
    exec(compile(data, str(HELPER), 'exec'), module.__dict__)
    return module


def parse_receipt(raw, manifest, lock_identity, helper):
    if len(raw) > 4096: raise ValueError(INVALID_RECEIPT)
    receipt = json.loads(raw)
    common = ('version','release','sourceDigest','productionDatabaseFingerprint','productionRoleFingerprint',
              'markerDev','markerIno')
    same = ('clusterId','sandboxId','ownerId','runtimeId','productionId','productionRoleId')
    separate = ('sandboxClusterId','productionClusterId','sandboxId','ownerId','runtimeId','productionId','productionRoleId')
    mode = manifest.get('clusterMode', 'same')
    keys = common + (separate + ('sandboxClusterFingerprint',) if mode == 'separate' else same)
    if not isinstance(receipt,dict) or tuple(receipt) != keys or json.dumps(receipt,separators=(',',':')).encode('ascii') != raw:
        raise ValueError(INVALID_RECEIPT)
    if (type(receipt['version']) is not int or receipt['version'] != (2 if mode == 'separate' else 1) or
            type(receipt['markerDev']) is not int or type(receipt['markerIno']) is not int or
            (receipt['markerDev'],receipt['markerIno']) != lock_identity[2:] or
            receipt['release'] != manifest['release'] or receipt['sourceDigest'] != manifest['sourceDigest'] or
            receipt['productionDatabaseFingerprint'] != helper.PROD_DB or receipt['productionRoleFingerprint'] != helper.PROD_ROLE):
        raise ValueError(INVALID_RECEIPT)
    if mode == 'separate':
        if receipt['sandboxClusterFingerprint'] != manifest['sandboxClusterFingerprint']: raise ValueError(INVALID_RECEIPT)
        evidence = {key:receipt[key] for key in separate}
        helper.validate_evidence(json.dumps(evidence,separators=(',',':')).encode('ascii'), 'separate', manifest['sandboxClusterFingerprint'])
    else:
        evidence = {key:receipt[key] for key in same}
        helper.validate_evidence(json.dumps(evidence,separators=(',',':')).encode('ascii'))
    return receipt


def load_manifest(helper):
    manifest = json.loads(helper.read_protected(helper.MANIFEST,16384,private=True))
    if (not isinstance(manifest,dict) or set(manifest) not in ({'adminUrl','productionUrl','sourceDigest','release'},
            {'adminUrl','productionUrl','sourceDigest','release','clusterMode','sandboxClusterFingerprint'}) or
            not all(isinstance(x,str) and x for x in manifest.values()) or
            not re.fullmatch(r'[a-f0-9]{64}',manifest['sourceDigest']) or not re.fullmatch(r'[a-f0-9]{40}',manifest['release'])):
        raise ValueError('Invalid manifest')
    if 'clusterMode' in manifest and (manifest['clusterMode'] != 'separate' or not re.fullmatch(r'[a-f0-9]{64}',manifest['sandboxClusterFingerprint'])):
        raise ValueError('Invalid manifest')
    for key in ('adminUrl','productionUrl'):
        parsed = urlsplit(manifest[key])
        if parsed.scheme not in ('postgres','postgresql') or parsed.hostname not in ('127.0.0.1','::1') or parsed.query or parsed.fragment:
            raise ValueError('Invalid database endpoint')
    if urlsplit(manifest['adminUrl']).path != '/postgres': raise ValueError('Invalid admin database')
    return manifest


def main():
    if os.geteuid() != 0 or not sys.flags.isolated or sys.argv[1:] != ['--writers-independently-frozen']:
        raise ValueError('Isolated root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__)) != ROOT / 'scripts/getprio-sandbox-recovery-operator.py': raise ValueError('Invalid operator')
    helper = load_helper()
    for directory in (ROOT,helper.LOCK.parent,helper.MANIFEST.parent,helper.NODE.parent): helper.ancestors(directory)
    helper.protected(helper.LOCK.parent,True,private=True); helper.protected(helper.MANIFEST.parent,True,private=True)
    fd = os.open(helper.LOCK,os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX | fcntl.LOCK_NB)
        identity = helper.verify_lock(fd)
        if helper.read_protected(helper.LOCK.parent/'installation.complete',128,private=True) != b'getprio-runtime-lock-v1\n' or os.path.lexists(helper.LOCK.parent/'installation.pending'):
            raise ValueError('Lock installation incomplete')
        if hashlib.sha256(helper.read_protected(pathlib.Path('/etc/machine-id'),4096)).hexdigest() != helper.MACHINE_SHA256 or helper.file_sha256(helper.NODE,256*1024*1024) != helper.NODE_SHA256:
            raise ValueError('Host identity mismatch')
        manifest = load_manifest(helper)
        receipt_path = helper.MANIFEST.parent/'provision-receipt.json'
        before = helper.read_protected(receipt_path,4096,private=True)
        receipt = parse_receipt(before,manifest,identity,helper)
        if helper.closure_digest() != manifest['sourceDigest'] or helper.verify_lock(fd) != identity: raise ValueError('Preflight changed')
        data = json.dumps({'adminUrl':manifest['adminUrl'],'productionUrl':manifest['productionUrl'],'receipt':receipt}).encode()
        bridge = helper.bridge_context(fd, identity) if manifest.get('clusterMode') == 'separate' else contextlib.nullcontext()
        with bridge:
            result = subprocess.run([str(helper.NODE),str(CHILD)],cwd=ROOT,env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},
                                    input=data,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=100,check=True,pass_fds=(fd,))
        if (result.stdout != b'verified-hold' or helper.closure_digest() != manifest['sourceDigest'] or
                helper.verify_lock(fd) != identity or helper.read_protected(receipt_path,4096,private=True) != before):
            raise ValueError('Recovery evidence changed')
        print('Sandbox verification completed; pending state remains for independent review.')
        return 75
    finally: os.close(fd)


if __name__ == '__main__':
    try: sys.exit(main())
    except Exception:
        print('Sandbox verification unavailable; preserve pending state.',file=sys.stderr)
        sys.exit(75)

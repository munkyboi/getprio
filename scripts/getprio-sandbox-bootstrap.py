#!/usr/bin/env python3
"""Compose new sandbox accounts and cluster initialization under one held lock.

This bootstrap deliberately retains the pending marker; it does not start or
deploy any service. An interruption requires independent recovery.
"""
import importlib.util
import hashlib
import json
import os
import pathlib
import re
import stat
import sys

ROOT = pathlib.Path('/var/www/getprio-sandbox')
CONTROL = pathlib.Path('/root/getprio-sandbox-provision')
HELPER_HASH = '6f735de634be532d8d0ebce039131655010e118aec80560828fdbf52f6090252'


def load_operator(name, expected_hash=None):
    for path in (pathlib.Path('/'), pathlib.Path('/var'), pathlib.Path('/var/www'), ROOT, ROOT / 'scripts'):
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('Unsafe operator directory')
    source = ROOT / 'scripts' / name
    info = os.lstat(source)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1:
        raise ValueError('Unsafe operator')
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino) or opened.st_size > 1024 * 1024:
            raise ValueError('Operator changed')
        data = os.read(fd, opened.st_size + 1)
        if len(data) != opened.st_size or (expected_hash and hashlib.sha256(data).hexdigest() != expected_hash):
            raise ValueError('Operator identity mismatch')
    finally: os.close(fd)
    spec = importlib.util.spec_from_loader(name.replace('-', '_'), loader=None)
    module = importlib.util.module_from_spec(spec)
    module.__file__ = str(source)
    exec(compile(data, str(source), 'exec'), module.__dict__)
    return module


def receipt(helper, name, lock_identity):
    value = json.loads(helper.read_protected(CONTROL / name, 16384, private=True))
    if (not isinstance(value, dict) or value.get('version') != 1 or
            (value.get('markerDev'), value.get('markerIno')) != lock_identity[2:] or
            not isinstance(value.get('release'), str) or not re.fullmatch(r'[a-f0-9]{40}', value['release']) or
            not isinstance(value.get('sourceDigest'), str) or not re.fullmatch(r'[a-f0-9]{64}', value['sourceDigest'])):
        raise ValueError('Invalid bootstrap receipt')
    return value


def main():
    if os.geteuid() != 0 or sys.argv[1:] != ['--writers-independently-frozen']:
        raise ValueError('Root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__)) != ROOT / 'scripts/getprio-sandbox-bootstrap.py':
        raise ValueError('Invalid bootstrap path')
    helper = load_operator('getprio-sandbox-provision-operator.py', HELPER_HASH)
    fd_text = os.environ.get('GETPRIO_RUNTIME_LOCK_FD', '')
    if not re.fullmatch(r'[1-9]\d*', fd_text, flags=re.ASCII): raise ValueError('Inherited lock required')
    fd = int(fd_text)
    identity = helper.verify_lock(fd)
    account_raw = helper.read_protected(CONTROL / 'accounts.json', 8192, private=True)
    cluster_raw = helper.read_protected(CONTROL / 'cluster-init.json', 16384, private=True)
    account_manifest = json.loads(account_raw)
    cluster_manifest = json.loads(cluster_raw)
    if (not isinstance(account_manifest, dict) or not isinstance(cluster_manifest, dict) or
            account_manifest.get('release') != cluster_manifest.get('release') or
            account_manifest.get('sourceDigest') != cluster_manifest.get('sourceDigest') or
            helper.closure_digest() != account_manifest.get('sourceDigest')):
        raise ValueError('Bootstrap manifests disagree')
    accounts = load_operator('getprio-sandbox-accounts.py')
    cluster = load_operator('getprio-sandbox-cluster-init.py')
    account_manifest = accounts.parse_manifest(account_raw)
    cluster_manifest = cluster.parse_manifest(cluster_raw)
    if (account_manifest['release'] != cluster_manifest['release'] or
            account_manifest['sourceDigest'] != cluster_manifest['sourceDigest']): raise ValueError('Bootstrap manifests disagree')
    if accounts.main() != 75 or helper.verify_lock(fd) != identity: raise ValueError('Accounts incomplete')
    account_receipt = receipt(helper, 'accounts-receipt.json', identity)
    if (account_receipt['release'] != account_manifest['release'] or
            account_receipt['sourceDigest'] != account_manifest['sourceDigest']): raise ValueError('Account receipt mismatch')
    groups = account_receipt.get('groups', {})
    users = account_receipt.get('users', {})
    if (not isinstance(groups, dict) or not isinstance(users, dict) or
            type(users.get('getprio-sandbox-db')) is not int or users['getprio-sandbox-db'] <= 0 or
            type(groups.get('getprio-sandbox-db')) is not int or groups['getprio-sandbox-db'] <= 0):
        raise ValueError('Account receipt incomplete')
    if cluster.main() != 75 or helper.verify_lock(fd) != identity: raise ValueError('Cluster incomplete')
    cluster_receipt = receipt(helper, 'cluster-init-receipt.json', identity)
    if (account_receipt['release'] != cluster_receipt['release'] or
            account_receipt['sourceDigest'] != cluster_receipt['sourceDigest'] or
            cluster_receipt.get('serviceUid') != users.get('getprio-sandbox-db') or
            cluster_receipt.get('serviceGid') != groups.get('getprio-sandbox-db') or
            not isinstance(cluster_receipt.get('clusterFingerprint'), str) or
            not re.fullmatch(r'[a-f0-9]{64}', cluster_receipt['clusterFingerprint']) or
            helper.closure_digest() != account_receipt['sourceDigest'] or helper.verify_lock(fd) != identity):
        raise ValueError('Bootstrap receipts disagree')
    print('Sandbox bootstrap completed; pending state remains for independent review.')
    return 75


if __name__ == '__main__':
    try: sys.exit(main())
    except Exception:
        print('Sandbox bootstrap refused or incomplete; preserve pending state.', file=sys.stderr)
        sys.exit(75)

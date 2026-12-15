#!/usr/bin/env python3
"""Held key-authority publisher using the pinned account measurement operator.

The key role has its own private configuration and destination directory so
its publication and retained backups cannot overwrite account-role evidence.
A trusted renewal caller must hold the lock and supply the renewal guard.
"""
import hashlib
import importlib.util
import os
import pathlib
import stat
import sys

ROOT = pathlib.Path('/var/www/getprio-sandbox')
ACCOUNT = ROOT/'scripts/getprio-sandbox-account-baseline-operator.py'
ACCOUNT_SHA256 = '719cb7552283c81c7b971cc37420b71ef346bcfb7a53678baa08147fe1bad8a3'
CONFIG = pathlib.Path('/root/getprio-sandbox-baseline/key-credentials.json')
DESTINATION = pathlib.Path('/etc/getprio/sandbox-key-authority/role.json')


def load_operator():
    for directory in reversed((ACCOUNT.parent, *ACCOUNT.parent.parents)):
        item = os.lstat(directory)
        if not stat.S_ISDIR(item.st_mode) or item.st_uid != 0 or item.st_mode & 0o022:
            raise ValueError('unsafe operator path')
    info = os.lstat(ACCOUNT)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or
            info.st_nlink != 1 or info.st_size > 1024*1024):
        raise ValueError('unsafe operator')
    fd = os.open(ACCOUNT, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd); raw = os.read(fd, 1024*1024+1)
        if ((opened.st_dev, opened.st_ino, opened.st_size) != (info.st_dev, info.st_ino, info.st_size) or
                len(raw) != opened.st_size or hashlib.sha256(raw).hexdigest() != ACCOUNT_SHA256):
            raise ValueError('operator mismatch')
    finally: os.close(fd)
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader('sandbox_key_publisher', loader=None))
    exec(compile(raw, str(ACCOUNT), 'exec'), module.__dict__)
    return module


def main(inherited_lock, renewal):
    if (os.geteuid() != 0 or sys.argv[1:] != ['--writers-independently-frozen', '--existing-pending'] or
            type(inherited_lock) is not int or inherited_lock < 0 or not isinstance(renewal, tuple) or
            len(renewal) != 2 or not callable(renewal[1])):
        raise ValueError('authenticated renewal required')
    operator = load_operator()
    operator.CONFIG = CONFIG
    operator.DESTINATION = DESTINATION
    return operator.main(inherited_lock, renewal)


if __name__ == '__main__':
    print('Sandbox key baseline is held until a trusted renewal caller is installed.', file=sys.stderr)
    sys.exit(1)

#!/usr/bin/env python3
"""Unmounted, fail-closed sandbox baseline producer supervisor.

It requires separately installed trusted files and does not create them. The
fixed producer is not yet installed, so this is not an activation mechanism.
"""
import hashlib
import json
import os
import re
import stat
import sys

MANIFEST = '/etc/getprio/sandbox-producer-manifest.json'
LOCK_TOOL = '/var/www/getprio/scripts/getprio-runtime-lock.py'
PRODUCER = '/var/www/getprio/scripts/sandbox-baseline-producer.cjs'
LOCK = '/root/getprio-runtime-lock/writer.lock'
FIELDS = {'pythonPath', 'pythonSha256', 'nodePath', 'nodeSha256', 'lockSha256', 'producerSha256', 'release'}


def secure_fd(filename, private=False):
    if not os.path.isabs(filename) or os.path.normpath(filename) != filename:
        raise ValueError('unsafe path')
    parent = os.path.dirname(filename)
    while True:
        info = os.lstat(parent)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe parent')
        if parent == '/':
            break
        parent = os.path.dirname(parent)
    before = os.lstat(filename)
    if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_mode & (0o077 if private else 0o022) or before.st_nlink != 1:
        raise ValueError('unsafe file')
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        actual = os.fstat(fd)
        if (before.st_dev, before.st_ino, before.st_size) != (actual.st_dev, actual.st_ino, actual.st_size) or not stat.S_ISREG(actual.st_mode) or actual.st_uid != 0 or actual.st_mode & (0o077 if private else 0o022) or actual.st_nlink != 1:
            raise ValueError('file changed')
        return fd
    except BaseException:
        os.close(fd)
        raise


def secure_read_manifest():
    fd = secure_fd(MANIFEST, private=True)
    try:
        if os.fstat(fd).st_size > 4096:
            raise ValueError('manifest too large')
        raw = os.read(fd, 4097)
        def unique(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    raise ValueError('duplicate manifest field')
                result[key] = value
            return result
        data = json.loads(raw, object_pairs_hook=unique)
        if not isinstance(data, dict) or set(data) != FIELDS:
            raise ValueError('invalid manifest')
        return data
    finally:
        os.close(fd)


def verify_pin(filename, expected, executable=False):
    if not isinstance(expected, str) or not re.fullmatch(r'[0-9a-f]{64}', expected):
        raise ValueError('invalid pin')
    fd = secure_fd(filename)
    try:
        before = os.fstat(fd)
        if executable and not before.st_mode & 0o111:
            raise ValueError('not executable')
        digest = hashlib.sha256()
        while True:
            chunk = os.read(fd, 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
        after = os.fstat(fd)
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or digest.hexdigest() != expected:
            raise ValueError('pin mismatch')
    finally:
        os.close(fd)


def command():
    data = secure_read_manifest()
    if not isinstance(data['release'], str) or not re.fullmatch(r'[a-f0-9]{40}', data['release']):
        raise ValueError('invalid release')
    for key in ('pythonPath', 'nodePath'):
        if not isinstance(data[key], str):
            raise ValueError('invalid executable')
    verify_pin(data['pythonPath'], data['pythonSha256'], executable=True)
    verify_pin(data['nodePath'], data['nodeSha256'], executable=True)
    verify_pin(LOCK_TOOL, data['lockSha256'])
    verify_pin(PRODUCER, data['producerSha256'])
    args = [data['pythonPath'], '-I', LOCK_TOOL, '--lock-file', LOCK, '--', data['nodePath'], PRODUCER]
    env = {'PATH': '/usr/bin:/bin', 'NODE_ENV': 'production', 'GETPRIO_RELEASE_SHA': data['release']}
    return args, env


def main():
    if os.geteuid() != 0:
        raise ValueError('root required')
    # Refuse root execution until lock-held source/dependency identity and the
    # producer trust chain are integrated and independently verified.
    raise ValueError('trusted producer chain is not installed')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        print('Sandbox baseline supervisor refused to start.', file=sys.stderr)
        sys.exit(1)

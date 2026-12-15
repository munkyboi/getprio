#!/usr/bin/env python3
"""Reconcile an interrupted observed-source installation under its lock.

Caller must authenticate the installed program and Git closure, freeze writers,
and retain the pending marker. This never removes a ref or clears that marker.
The fixed production CLI requires a trusted installation and frozen writers.
"""
import fcntl
import hashlib
import json
import os
import pathlib
import stat
import sys
import types


def baseline_commit(path, owner):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 256:
            raise ValueError('unsafe source baseline')
        data = os.read(fd, 257)
        parsed = json.loads(data)
        if not isinstance(parsed, dict) or set(parsed) != {'commit'} or json.dumps(parsed, separators=(',', ':')).encode('ascii') != data:
            raise ValueError('invalid source baseline')
        return parsed['commit']
    finally:
        os.close(fd)


def recover(root, lock, verifier, importer, initializer, installer, owner=0):
    verifier._locked_production()
    info = lock.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('unsafe lock directory')
    installer.verify_repository(root, verifier.trusted_git(), owner)
    baseline = lock / 'production-source-baseline.json'
    symbolic = importer.run_git(root, ['symbolic-ref', '-q', importer.DEST_REF], check=False)
    if symbolic.returncode != 1: raise ValueError('unexpected source ref type')
    ref = importer.run_git(root, ['rev-parse', '--verify', '--quiet', importer.DEST_REF], check=False)
    if ref.returncode != 0 or ref.stdout.decode('ascii').strip() != importer.COMMIT:
        raise ValueError('unexpected source ref')
    verify = lambda commit: verifier.assert_staged_backend_matches(root, commit, root / 'backend/src')
    if os.path.lexists(baseline):
        if baseline_commit(baseline, owner) != importer.COMMIT: raise ValueError('unexpected source baseline')
        verify(importer.COMMIT)
    else:
        verifier._locked_production()
        initializer.initialize(lock, importer.COMMIT, verify, owner=owner)
    verifier._locked_production()
    return 'verified'


LOCK = pathlib.Path('/root/getprio-runtime-lock')
ROOT = pathlib.Path('/var/www/getprio')
PROGRAMS = {
    'production-source-install.py': '902063b57d4241846493c211f499d542aa939774e674aa6248f6bac11907281a',
    'production-source-bundle-import.py': '3e455ba100cc77156d19dfdb1e64fc1bd1e12c8afd92144fbafe2c1e109ecedc',
    'production-source-baseline-init.py': '8033668f4d6880192db9b77dbb706322d78da89237fa5d11fb42ace18e30da2e',
    'production-stage-verifier.py': 'edb6c34979e460ac593468f6e298ce8b6bdf225ae915baaff7f28b2fd48ac2f4',
    'production-backend-adapter.py': '24190521f26d295b0d211a135f6fb7859324e1ac2389aa75a83e1d88ab3723e4',
    'production-release-pm2.py': '8cc224cd15efb15cf8036b3d343c5c3cfa3a0c31e680cbf072e15cdb6fe6299f',
    'maintenance-622-bounded.py': '497790fa24cac6dd2127c7d58af6f4ebf761848d70476b461668929f4e53d823',
}


def verified_programs(directory, expected, owner=0):
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('unsafe installation directory')
    contents = {}
    for name, digest in expected.items():
        fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            item = os.fstat(fd)
            if not stat.S_ISREG(item.st_mode) or item.st_uid != owner or item.st_nlink != 1 or item.st_mode & 0o022 or item.st_size > 4 * 1024 * 1024:
                raise ValueError('unsafe installed program')
            with os.fdopen(os.dup(fd), 'rb') as stream:
                data = stream.read(4 * 1024 * 1024 + 1)
            if len(data) != item.st_size or hashlib.sha256(data).hexdigest() != digest:
                raise ValueError('installed program mismatch')
            contents[name] = data
        finally:
            os.close(fd)
    return contents


def run_installed():
    """Fixed inputs only; trusted interpreter and frozen writers remain required."""
    if os.geteuid() != 0 or not sys.flags.isolated or pathlib.Path(__file__) != LOCK / 'production-source-install-recovery.py':
        raise ValueError('fixed isolated entry required')
    for directory in (pathlib.Path('/'), pathlib.Path('/root')):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe installation ancestor')
    contents = verified_programs(LOCK, PROGRAMS)
    def load(name):
        path = LOCK / name
        module = types.ModuleType('getprio_' + name.replace('-', '_').replace('.', '_'))
        module.__file__ = str(path)
        exec(compile(contents[name], str(path), 'exec'), module.__dict__)
        return module
    verifier = load('production-stage-verifier.py')
    importer = load('production-source-bundle-import.py')
    initializer = load('production-source-baseline-init.py')
    installer = load('production-source-install.py')
    return recover(ROOT, LOCK, verifier, importer, initializer, installer)


def with_pending_lock(directory, action, owner=0):
    """Acquire the existing writer lock without consuming its pending marker."""
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('unsafe lock directory')
    def private_file(name, limit):
        fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            item = os.fstat(fd)
            if not stat.S_ISREG(item.st_mode) or item.st_uid != owner or item.st_nlink != 1 or stat.S_IMODE(item.st_mode) != 0o600 or item.st_size > limit:
                raise ValueError('unsafe lock marker')
            return os.read(fd, limit + 1)
        finally:
            os.close(fd)
    def check_installation():
        if os.path.lexists(directory / 'installation.pending') or private_file('installation.complete', 128) != b'getprio-runtime-lock-v1\n':
            raise ValueError('runtime installation incomplete')
    check_installation()
    fd = os.open(directory / 'writer.lock', os.O_RDWR | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or opened.st_uid != owner or opened.st_nlink != 1 or stat.S_IMODE(opened.st_mode) != 0o600:
            raise ValueError('unsafe writer lock')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        named = (directory / 'writer.lock').lstat()
        if (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino):
            raise ValueError('writer lock changed')
        check_installation()
        if not private_file('operation.pending', 1024): raise ValueError('pending marker required')
        return action(fd)
    finally:
        os.close(fd)


def run_installed_locked():
    def action(fd):
        previous = os.environ.get('GETPRIO_RUNTIME_LOCK_FD')
        os.environ['GETPRIO_RUNTIME_LOCK_FD'] = str(fd)
        try:
            return run_installed()
        finally:
            if previous is None:
                os.environ.pop('GETPRIO_RUNTIME_LOCK_FD', None)
            else:
                os.environ['GETPRIO_RUNTIME_LOCK_FD'] = previous
    return with_pending_lock(LOCK, action)


if __name__ == '__main__':
    try:
        if len(sys.argv) != 1: raise ValueError('arguments not accepted')
        result = run_installed_locked()
        if result != 'verified': raise ValueError('recovery unavailable')
        print('Source baseline verified; pending retained')
    except Exception:
        print('Source recovery unavailable; retain pending state', file=sys.stderr)
        sys.exit(1)

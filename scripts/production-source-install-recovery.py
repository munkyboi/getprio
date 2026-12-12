#!/usr/bin/env python3
"""Reconcile an interrupted observed-source installation under its lock.

Caller must authenticate the installed program and Git closure, freeze writers,
and retain the pending marker. This never removes a ref or clears that marker.
The fixed production CLI remains held until those prerequisites are proven.
"""
import json
import os
import pathlib
import stat
import sys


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


if __name__ == '__main__':
    print('Source recovery remains held; retain pending state', file=sys.stderr)
    sys.exit(1)

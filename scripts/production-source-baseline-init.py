#!/usr/bin/env python3
"""Initialize a source identity only after the locked live tree matches Git.

The explicit commit must already exist locally and be independently approved.
A caller must establish the trusted installation and freeze other writers. This
program never overwrites an existing baseline or changes the checkout.
"""
import importlib.util
import json
import os
import pathlib
import re
import stat
import sys

LOCK = pathlib.Path('/root/getprio-runtime-lock')
ROOT = pathlib.Path('/var/www/getprio')
SHA = re.compile(r'^[a-f0-9]{40}$')


def initialize(directory, commit, verify, owner=0):
    if not SHA.fullmatch(commit or ''): raise ValueError('invalid commit')
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700 or directory.resolve(strict=True) != directory:
        raise ValueError('unsafe baseline directory')
    verify(commit)
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        name = 'production-source-baseline.json'
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            os.fchmod(fd, 0o600)
            data = json.dumps({'commit':commit}, separators=(',', ':')).encode('ascii')
            while data:
                count = os.write(fd, data)
                if count <= 0: raise ValueError('baseline write failed')
                data = data[count:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(parent)
    finally:
        os.close(parent)


def main():
    if len(sys.argv) != 2 or not SHA.fullmatch(sys.argv[1]): raise ValueError('invalid request')
    if pathlib.Path(__file__) != LOCK / 'production-source-baseline-init.py': raise ValueError('fixed entrypoint required')
    for directory in (pathlib.Path('/'), pathlib.Path('/root'), LOCK):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & (0o077 if directory == LOCK else 0o022): raise ValueError('unsafe directory')
    for name in ('production-source-baseline-init.py', 'production-stage-verifier.py'):
        info = (LOCK / name).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022: raise ValueError('unsafe program')
    verifier_path = LOCK / 'production-stage-verifier.py'
    spec = importlib.util.spec_from_file_location('production_stage_verifier', verifier_path)
    verifier = importlib.util.module_from_spec(spec); spec.loader.exec_module(verifier)
    verifier._locked_production()
    initialize(LOCK, sys.argv[1], lambda commit: verifier.assert_staged_backend_matches(ROOT, commit, ROOT / 'backend/src'))
    print('source baseline initialized')


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Source baseline unavailable; retain pending state', file=sys.stderr)
        sys.exit(1)

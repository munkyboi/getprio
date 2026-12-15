#!/usr/bin/env python3
"""Bind the observed-source bundle to the locked, installed verifier.

The caller must authenticate this code and independently freeze all writers.
Failures preserve the wrapper pending marker and any partial private bundle.
"""
import hashlib
import os
import pathlib
import stat
import sys
import types

LOCK = pathlib.Path('/root/getprio-runtime-lock')
ROOT = pathlib.Path('/var/www/getprio')
RECOVERY_SHA256 = 'cf2fe67c26485564eaa35a0aa6115acd06f30248bfac382db44a889909ac6cca'
BUNDLE_SHA256 = '3a9385e3bcb30ae3f86c6f55ed6ab8eb2ce54c56b1e354a0cbbbcf9cc40239bb'
MAX_BUNDLE = 32 * 1024 * 1024


def load_recovery(directory, owner=0):
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('unsafe installation directory')
    filename = directory / 'production-source-install-recovery.py'
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > 4 * 1024 * 1024:
            raise ValueError('unsafe recovery program')
        with os.fdopen(os.dup(fd), 'rb') as stream: data = stream.read(4 * 1024 * 1024 + 1)
        if len(data) != info.st_size or hashlib.sha256(data).hexdigest() != RECOVERY_SHA256:
            raise ValueError('recovery program mismatch')
    finally:
        os.close(fd)
    module = types.ModuleType('getprio_source_recovery'); module.__file__ = str(filename)
    exec(compile(data, str(filename), 'exec'), module.__dict__)
    return module


def create_bundle(directory, data, expected, guard, owner=0):
    guard()
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('unsafe bundle directory')
    if len(data) > MAX_BUNDLE or hashlib.sha256(data).hexdigest() != expected:
        raise ValueError('bundle mismatch')
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open('observed-source.bundle', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            os.fchmod(fd, 0o600)
            view = memoryview(data)
            while view:
                count = os.write(fd, view)
                if count <= 0: raise OSError('bundle write failed')
                view = view[count:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(parent)
    finally:
        os.close(parent)
    guard()


def run(data):
    if os.geteuid() != 0 or not sys.flags.isolated or len(sys.argv) != 1:
        raise ValueError('fixed isolated invocation required')
    recovery = load_recovery(LOCK)
    contents = recovery.verified_programs(LOCK, recovery.PROGRAMS)
    def load(name):
        filename = LOCK / name
        module = types.ModuleType('getprio_' + name.replace('-', '_').replace('.', '_')); module.__file__ = str(filename)
        exec(compile(contents[name], str(filename), 'exec'), module.__dict__)
        return module
    verifier = load('production-stage-verifier.py')
    importer = load('production-source-bundle-import.py')
    initializer = load('production-source-baseline-init.py')
    installer = load('production-source-install.py')
    if importer.EXPECTED_SHA256 != BUNDLE_SHA256: raise ValueError('bundle identity mismatch')
    create_bundle(LOCK, data, BUNDLE_SHA256, verifier._locked_production)
    installer.install(ROOT, LOCK, LOCK / 'observed-source.bundle', verifier, importer, initializer)
    print('Observed source baseline verified')


if __name__ == '__main__':
    try: run(sys.stdin.buffer.read(MAX_BUNDLE + 1))
    except Exception:
        print('Source bootstrap unavailable; retain pending state and inspect before retry', file=sys.stderr)
        sys.exit(1)

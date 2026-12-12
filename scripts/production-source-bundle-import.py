#!/usr/bin/env python3
"""Import only the reviewed observed-source commit into a new private Git ref.

The bundle must be delivered through an independently authenticated, reviewed
installation process. This does not alter the checkout or initialize a baseline.
The fixed-path production CLI is held until that installation is established.
"""
import hashlib
import os
import pathlib
import stat
import subprocess
import sys

ROOT = pathlib.Path('/var/www/getprio')
LOCK = pathlib.Path('/root/getprio-runtime-lock')
EXPECTED_SHA256 = '3a9385e3bcb30ae3f86c6f55ed6ab8eb2ce54c56b1e354a0cbbbcf9cc40239bb'
COMMIT = '5fafdbae0181c3bc6b37960035cdbf0bb322f018'
BUNDLE_REF = 'refs/heads/codex/verified-live-source-20261212'
DEST_REF = 'refs/getprio/source-baseline/' + COMMIT
ENV = {'PATH':'/usr/bin:/bin', 'HOME':'/nonexistent', 'GIT_CONFIG_NOSYSTEM':'1',
       'GIT_CONFIG_GLOBAL':'/dev/null', 'GIT_NO_REPLACE_OBJECTS':'1', 'GIT_NO_LAZY_FETCH':'1', 'GIT_OPTIONAL_LOCKS':'0'}


def run_git(root, args, fd=None, check=True):
    return subprocess.run(['/usr/bin/git', '-C', str(root), '-c', 'core.hooksPath=/dev/null',
                           '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', *args], env=ENV, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=60, check=check, pass_fds=(() if fd is None else (fd,)))


def import_bundle(root, bundle, digest=EXPECTED_SHA256, owner=0):
    fd = os.open(bundle, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 32 * 1024 * 1024:
            raise ValueError('unsafe bundle')
        h = hashlib.sha256()
        while True:
            block = os.read(fd, 65536)
            if not block: break
            h.update(block)
        if h.hexdigest() != digest: raise ValueError('bundle mismatch')
        path = '/proc/self/fd/' + str(fd)
        existing = run_git(root, ['show-ref', '--verify', '--quiet', DEST_REF], check=False)
        if existing.returncode != 1: raise ValueError('baseline ref already exists or unavailable')
        heads = run_git(root, ['bundle', 'list-heads', path], fd=fd).stdout.decode('ascii').splitlines()
        if heads != [COMMIT + ' ' + BUNDLE_REF]: raise ValueError('unexpected bundle ref')
        run_git(root, ['bundle', 'verify', path], fd=fd)
        # Fetch objects without updating any refs, then create the one dedicated
        # ref atomically only if it does not exist. Failure retains pending.
        run_git(root, ['fetch', '--no-tags', '--no-write-fetch-head', path, BUNDLE_REF], fd=fd)
        run_git(root, ['update-ref', '--no-deref', DEST_REF, COMMIT, '0' * 40])
        if run_git(root, ['rev-parse', '--verify', DEST_REF + '^{commit}']).stdout.decode('ascii').strip() != COMMIT:
            raise ValueError('imported ref mismatch')
    finally:
        os.close(fd)


if __name__ == '__main__':
    # Deliberately held: install identity and privileged writer boundary are not
    # yet established on the target. No host Git writes are permitted here.
    print('Source bundle import remains held', file=sys.stderr)
    sys.exit(1)

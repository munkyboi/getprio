#!/usr/bin/env python3
"""Extract a CI-built static bundle under the inherited production lock.

This is unmounted and does not authorize or perform a release. The caller must
provide the authenticated target/digest and freeze other writers.
"""
import importlib.util
import os
import pathlib
import re
import signal
import stat
import subprocess
import sys
import tarfile

ROOT = pathlib.Path('/root/getprio-runtime-lock')
SURFACES = frozenset(('frontend', 'customer', 'vendor', 'platform', 'developer'))
MAX_BYTES = 512 * 1024 * 1024
MAX_FILE_BYTES = 128 * 1024 * 1024
MAX_FILES = 100000


def _parts(name):
    if name.startswith('./'):
        name = name[2:]
    parts = name.rstrip('/').split('/')
    if (len(name.encode('utf-8')) > 1024 or len(parts) > 32 or not parts or
            parts[0] not in SURFACES or any(not p or p in ('.', '..') for p in parts)):
        raise ValueError('invalid bundle path')
    return parts


def _directory(root_fd, parts, budget):
    fd = os.dup(root_fd)
    try:
        for part in parts:
            try:
                os.mkdir(part, 0o755, dir_fd=fd)
                budget[0] += 1
                if budget[0] > MAX_FILES:
                    raise ValueError('too many staged entries')
            except FileExistsError:
                pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            info = os.fstat(child)
            if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                os.close(child)
                raise ValueError('unsafe stage directory')
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def extract_bundle(stream, destination):
    """Extract only directories and regular files into an empty private stage."""
    stage_fd = os.open(destination, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    seen, total, budget = set(), 0, [0]
    try:
        info = os.fstat(stage_fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700 or os.listdir(stage_fd):
            raise ValueError('unsafe stage root')
        with tarfile.open(fileobj=stream, mode='r|*') as archive:
            for member in archive:
                if member.name in ('.', './') and member.isdir():
                    continue
                parts = _parts(member.name)
                name = '/'.join(parts)
                if name in seen or len(seen) >= MAX_FILES:
                    raise ValueError('duplicate or excessive bundle entries')
                seen.add(name)
                if member.isdir():
                    fd = _directory(stage_fd, parts, budget)
                    os.close(fd)
                    continue
                if not member.isfile() or member.size < 0 or member.size > MAX_FILE_BYTES:
                    raise ValueError('unsupported bundle entry')
                total += member.size
                if total > MAX_BYTES:
                    raise ValueError('bundle too large')
                mode = member.mode & 0o777
                if mode & 0o022 or not mode & 0o004:
                    raise ValueError('unsafe bundle mode')
                parent = _directory(stage_fd, parts[:-1], budget)
                try:
                    budget[0] += 1
                    if budget[0] > MAX_FILES:
                        raise ValueError('too many staged entries')
                    fd = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent)
                    try:
                        source = archive.extractfile(member)
                        if source is None:
                            raise ValueError('bundle file unavailable')
                        remaining = member.size
                        while remaining:
                            chunk = source.read(min(remaining, 1024 * 1024))
                            if not chunk:
                                raise ValueError('incomplete bundle')
                            view = memoryview(chunk)
                            while view:
                                written = os.write(fd, view)
                                if written <= 0:
                                    raise ValueError('bundle write failed')
                                view = view[written:]
                            remaining -= len(chunk)
                        os.fchmod(fd, mode)
                        os.fsync(fd)
                    finally:
                        os.close(fd)
                    os.fsync(parent)
                finally:
                    os.close(parent)
        if not SURFACES.issubset({name.split('/')[0] for name in seen}):
            raise ValueError('missing bundle surface')
        os.fsync(stage_fd)
    finally:
        os.close(stage_fd)


def _guard():
    if os.geteuid() != 0 or pathlib.Path(__file__) != ROOT / 'production-static-stage.py':
        raise ValueError('fixed production entry required')
    for directory in (pathlib.Path('/'), pathlib.Path('/root'), ROOT):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe production ancestor')
    for name in ('production-static-stage.py', 'production-static-transaction.cjs', 'production-backend-adapter.py', 'production-release-pm2.py', 'maintenance-622-bounded.py'):
        info = (ROOT / name).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022:
            raise ValueError('unsafe installed program')
    for executable in ('/usr/bin/node', '/usr/bin/git'):
        info = pathlib.Path(executable).resolve(strict=True).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe system executable')
    spec = importlib.util.spec_from_file_location('production_backend_adapter', ROOT / 'production-backend-adapter.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module._production_guard(pathlib.Path('/var/www/getprio'))


def main():
    if len(sys.argv) != 4 or not re.fullmatch(r'[a-f0-9]{24}', sys.argv[1]) or not re.fullmatch(r'[a-f0-9]{40}', sys.argv[2]) or not re.fullmatch(r'[a-f0-9]{64}', sys.argv[3]):
        raise ValueError('invalid stage request')
    ident, target, expected = (bytes.fromhex(value).hex() for value in sys.argv[1:])
    _guard()
    # A stalled upload must not hold the writer lock indefinitely. The wrapper
    # retains the pending marker if this process is interrupted or times out.
    signal.alarm(180)
    # Prevent stale or unrelated targets. Git must already have been fetched by
    # the trusted operator; this code does not fetch or modify the checkout.
    env = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_OPTIONAL_LOCKS': '0'}
    observed = subprocess.run(['/usr/bin/git', '-C', '/var/www/getprio', 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, check=True).stdout.decode('ascii').strip()
    if observed != target:
        raise ValueError('target is not fetched main')
    stage = ROOT / ('static-stage.' + ident)
    os.mkdir(stage, 0o700)
    extract_bundle(sys.stdin.buffer, stage)
    code = "const t=require('/root/getprio-runtime-lock/production-static-transaction.cjs'),c=require('node:crypto');process.stdout.write(c.createHash('sha256').update(JSON.stringify(t.stagedInventory({stage:process.argv[1]}))).digest('hex'))"
    result = subprocess.run(['/usr/bin/node', '-e', code, str(stage)], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60, check=True)
    if result.stdout.decode('ascii') != expected:
        raise ValueError('bundle digest mismatch')
    print('verified')

if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('Static staging failed; retain pending state', file=sys.stderr)
        sys.exit(1)

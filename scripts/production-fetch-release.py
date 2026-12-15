#!/usr/bin/env python3
"""Receive a CI-authenticated Git bundle and exec the locked release bootstrap.

Caller authenticates target/digest and code, holds the lock and freezes writers.
Failures leave bundle and pending marker for inspection; no automatic retry.
"""
import hashlib
import os
import pathlib
import re
import selectors
import signal
import stat
import subprocess
import sys
import time

LOCK = pathlib.Path('/root/getprio-runtime-lock')
ROOT = pathlib.Path('/var/www/getprio')
SHA40 = r'[a-f0-9]{40}'
SHA64 = r'[a-f0-9]{64}'
TARGET_REF = 'refs/remotes/origin/main'
SYMBOLIC_MESSAGE = 'symbolic target ref unavailable'
MAX_BUNDLE = 512 * 1024 * 1024
ENV = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0', 'LC_ALL': 'C'}


def receive(fd, parent, name, size, digest):
    if not 0 < size <= MAX_BUNDLE or not re.fullmatch(SHA64, digest): raise ValueError('invalid bundle')
    out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        os.fchmod(out, 0o600); hasher = hashlib.sha256(); remaining = size
        while remaining:
            data = os.read(fd, min(65536, remaining))
            if not data: raise ValueError('truncated bundle')
            remaining -= len(data); hasher.update(data)
            view = memoryview(data)
            while view:
                count = os.write(out, view)
                if count <= 0: raise OSError('bundle write failed')
                view = view[count:]
        if hasher.hexdigest() != digest: raise ValueError('bundle mismatch')
        os.fsync(out)
    finally: os.close(out)
    os.fsync(parent)


def read_bounded(process, deadline):
    output = bytearray()
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not selector.select(remaining): raise TimeoutError('Git timed out; inspect descendants')
            part = os.read(process.stdout.fileno(), min(65536, 65537 - len(output)))
            if not part: break
            output.extend(part)
            if len(output) > 65536: raise ValueError('Git response too large')
    return output


def invoke_git(root, git, args):
    process = subprocess.Popen([git, '-C', str(root), '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', *args], env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    deadline = time.monotonic() + 120
    try:
        output = read_bounded(process, deadline)
        remaining = deadline - time.monotonic()
        if remaining <= 0 or process.wait(timeout=remaining) != 0: raise ValueError('Git operation unavailable')
    except BaseException:
        process.stdout.close()
        if process.returncode is None:
            try: process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                try: os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError: pass
                process.wait(timeout=10)
        raise
    finally: process.stdout.close()
    return output.decode('ascii').strip()


def fetch(root, bundle, target, git='/usr/bin/git'):
    if not re.fullmatch(SHA40, target): raise ValueError('invalid target')
    def invoke(args): return invoke_git(root, git, args)
    if invoke(['bundle', 'list-heads', str(bundle)]).splitlines() != [target + ' refs/heads/getprio-release']: raise ValueError('bundle target mismatch')
    if invoke(['for-each-ref', '--format=%(symref)', TARGET_REF]): raise ValueError(SYMBOLIC_MESSAGE)
    previous = invoke(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'])
    if not re.fullmatch(SHA40, previous): raise ValueError('invalid existing target')
    invoke(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', str(bundle), 'refs/heads/getprio-release'])
    if invoke(['rev-parse', '--verify', target + '^{commit}']) != target: raise ValueError('target unavailable')
    if invoke(['for-each-ref', '--format=%(symref)', TARGET_REF]): raise ValueError(SYMBOLIC_MESSAGE)
    invoke(['update-ref', '--no-deref', TARGET_REF, target, previous])


def run(args, verifier, installer):
    if len(args) != 5 or not re.fullmatch(r'[a-f0-9]{24}', args[0]) or not re.fullmatch(SHA40, args[1]) or not re.fullmatch(SHA64, args[2]) or not re.fullmatch(r'[1-9]\d{0,9}', args[3], re.ASCII) or not re.fullmatch(SHA64, args[4]): raise ValueError('invalid request')
    ident, target, static_digest, size, digest = args
    verifier._locked_production()
    git = verifier.trusted_git(); installer.verify_repository(ROOT, git)
    directory = os.open(LOCK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700: raise ValueError('unsafe lock directory')
        name = 'release-bundle.' + ident
        receive(0, directory, name, int(size), digest)
        verifier._locked_production(); installer.verify_repository(ROOT, git)
        fetch(ROOT, LOCK / name, target, str(git))
        verifier._locked_production()
    finally: os.close(directory)
    fd = int(os.environ.get('GETPRIO_RUNTIME_LOCK_FD', '-1'))
    if not 3 <= fd <= 1024: raise ValueError('lock unavailable')
    os.set_inheritable(fd, True)
    os.execve('/usr/bin/python3', ['/usr/bin/python3', '-I', str(LOCK / 'production-release-bootstrap.py'), ident, target, static_digest], {'PATH': '/usr/bin:/bin', 'HOME': '/root', 'GETPRIO_RUNTIME_LOCK_FD': str(fd)})


if __name__ == '__main__':
    print('Protected fetch remains held until trusted delivery is integrated', file=sys.stderr)
    sys.exit(1)

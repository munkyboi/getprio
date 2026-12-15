#!/usr/bin/env python3
"""Authenticated caller only; retain pending on failure. No host invocation by itself."""
import ast
import hashlib
import os
import pathlib
import signal
import stat
import subprocess
import sys
import types

LOCK = pathlib.Path('/root/getprio-runtime-lock')
STAGE = pathlib.Path('/root/getprio-host-stage')
INSTALLER_SHA = 'dee5724142ba8d1b7ebfadd7ab7a6a648c5fd8031b8ae229c1ee468d7ba87543'
INITIALIZER_SHA = '1feaf5bfa4abb544c9082f32a437a031795b1cdf7d029b14452e40d84fb468da'
LIMIT = 4 * 1024 * 1024


def verified(path, digest):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > LIMIT:
            raise ValueError('unsafe program')
        with os.fdopen(os.dup(fd), 'rb') as stream: data = stream.read(LIMIT + 1)
        if len(data) != info.st_size or hashlib.sha256(data).hexdigest() != digest: raise ValueError('program mismatch')
        return data
    finally: os.close(fd)


def run_child(command, data, fd, timeout=300):
    # A timed-out subprocess remains unreaped until identity-safe termination;
    # descendants are in the new process group unless they deliberately escape.
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env={'PATH': '/usr/bin:/bin', 'HOME': '/root', 'GETPRIO_RUNTIME_LOCK_FD': str(fd)},
                               pass_fds=(fd,), start_new_session=True)
    try:
        output, _ = process.communicate(data, timeout=timeout)
    except subprocess.TimeoutExpired:
        try: os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        process.communicate(timeout=10)
        # A surviving group or a process that escaped remains uncertain; caller
        # retains the marker and inspects descendants before any retry.
        raise TimeoutError('initializer timed out; inspect descendants')
    if process.returncode != 0: raise ValueError('initializer failed')
    return output


MARKER_NAME = 'baseline-initialization.pending'
MARKER_BYTES = b'getprio-baseline-initialization-v1\n'


def marker_state(directory, name, expected, owner=0):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size != len(expected) or os.read(fd, len(expected) + 1) != expected:
            raise ValueError('unsafe operation marker')
        return (info.st_dev, info.st_ino)
    finally: os.close(fd)


def create_marker(directory, owner=0):
    fd = os.open(MARKER_NAME, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        os.fchmod(fd, 0o600)
        if os.write(fd, MARKER_BYTES) != len(MARKER_BYTES): raise OSError('short marker write')
        os.fsync(fd)
    finally: os.close(fd)
    os.fsync(directory)
    return marker_state(directory, MARKER_NAME, MARKER_BYTES, owner)


def remove_marker(directory, expected, owner=0):
    if marker_state(directory, MARKER_NAME, MARKER_BYTES, owner) != expected: raise ValueError('operation marker changed')
    os.unlink(MARKER_NAME, dir_fd=directory)
    os.fsync(directory)


def run(data, recovering=False):
    if os.geteuid() != 0 or not sys.flags.isolated or len(sys.argv) != 1 or len(data) > LIMIT or hashlib.sha256(data).hexdigest() != INITIALIZER_SHA:
        raise ValueError('invalid invocation')
    for directory in (pathlib.Path('/'), pathlib.Path('/root'), STAGE, LOCK):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & (0o077 if directory in (STAGE, LOCK) else 0o022): raise ValueError('unsafe directory')
    installer = verified(STAGE / 'production-host-install.py', INSTALLER_SHA)
    tree = ast.parse(installer)
    values = [n.value for n in tree.body if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id == 'MANIFEST']
    if len(values) != 1: raise ValueError('manifest unavailable')
    manifest = ast.literal_eval(values[0])
    contents = {name: verified(LOCK / name, digest) for name, digest in manifest.items()}
    verifier = types.ModuleType('getprio_stage_verifier'); verifier.__file__ = str(LOCK / 'production-stage-verifier.py')
    exec(compile(contents['production-stage-verifier.py'], verifier.__file__, 'exec'), verifier.__dict__)
    verifier._locked_production()
    fd = int(os.environ.get('GETPRIO_RUNTIME_LOCK_FD', '-1'))
    if fd < 3 or fd > 1024: raise ValueError('lock unavailable')
    expression = "const fs=require('fs'),Module=require('module');const m=new Module('/root/getprio-runtime-lock/production-baseline-initialize.cjs');m.filename='/root/getprio-runtime-lock/production-baseline-initialize.cjs';m.paths=Module._nodeModulePaths('/root/getprio-runtime-lock');m._compile(fs.readFileSync(0,'utf8'),m.filename);m.exports.run(Number(process.env.GETPRIO_RUNTIME_LOCK_FD)).then(()=>process.stdout.write('Baselines verified\\n')).catch(()=>{process.exitCode=1})"
    directory = os.open(LOCK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        marker = marker_state(directory, MARKER_NAME, MARKER_BYTES) if recovering else create_marker(directory)
        output = run_child(['/usr/bin/node', '-e', expression], data, fd)
        if output != b'Baselines verified\n': raise ValueError('initializer unavailable')
        verifier._locked_production()
        remove_marker(directory, marker)
    finally: os.close(directory)
    print('Baselines verified')


if __name__ == '__main__':
    try: run(sys.stdin.buffer.read(LIMIT + 1))
    except Exception:
        print('Baseline initialization unavailable; retain pending state and inspect descendant processes before retry', file=sys.stderr)
        sys.exit(1)

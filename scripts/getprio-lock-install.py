#!/usr/bin/env python3
"""Operator-controlled lock installation; an external writer freeze is required.

The acknowledgement does not verify remote jobs or manual writers. Do not run
on a host until those writers have been independently frozen and drained.
"""
import hashlib
import os
import pathlib
import signal
import stat
import sys

HELPER_SHA256 = '632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf'
COMPLETE = b'getprio-runtime-lock-v1\n'
MACHINE_SHA256 = 'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94'
HOST_STAGE = pathlib.Path('/root/getprio-lock-install-stage')


def create_file(directory, name, data):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        os.fchmod(fd, 0o600)
        remaining = memoryview(data)
        while remaining:
            count = os.write(fd, remaining)
            if count <= 0:
                raise OSError('short write')
            remaining = remaining[count:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(directory)


def install(root, helper, *, target, owner, fault=None):
    """Create only absent state; retain any partial state for operator review."""
    root = pathlib.Path(root)
    if not root.is_absolute() or pathlib.Path(os.path.realpath(root)) != root:
        raise ValueError('fixture root must be canonical')
    st = os.lstat(root)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != owner or st.st_mode & 0o077:
        raise ValueError('unsafe installation parent')
    fd = os.open(helper, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > 1024 * 1024:
            raise ValueError('unsafe helper')
        data = os.read(fd, 1024 * 1024 + 1)
    finally:
        os.close(fd)
    if hashlib.sha256(data).hexdigest() != HELPER_SHA256:
        raise ValueError('helper digest mismatch')
    parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.mkdir(target, 0o700, dir_fd=parent)
        os.fsync(parent)
        directory = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            create_file(directory, 'installation.pending', b'install in progress\n')
            create_file(directory, 'writer.lock', b'')
            if fault == 'after-lock':
                os._exit(73)
            if fault == 'hang-after-lock':
                while True:
                    signal.pause()
            create_file(directory, 'getprio-runtime-lock.py', data)
            verify_file(directory, 'writer.lock', b'', owner)
            verify_file(directory, 'getprio-runtime-lock.py', data, owner)
            create_file(directory, 'installation.complete', COMPLETE)
            verify_file(directory, 'installation.complete', COMPLETE, owner)
            verify_file(directory, 'installation.pending', b'install in progress\n', owner)
            if set(os.listdir(directory)) != {'installation.pending', 'writer.lock', 'getprio-runtime-lock.py', 'installation.complete'}:
                raise ValueError('unexpected installation state')
            if fault == 'after-complete':
                os._exit(74)
            os.unlink('installation.pending', dir_fd=directory)
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        os.close(parent)


def verify_file(directory, name, expected, owner):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077 or info.st_nlink != 1 or info.st_size != len(expected) or os.read(fd, len(expected) + 1) != expected:
            raise ValueError('installation readback mismatch')
    finally:
        os.close(fd)


def private_install(root, helper, *, fault=None):
    if os.geteuid() == 0:
        raise ValueError('private installer refuses root')
    install(root, helper, target='runtime', owner=os.geteuid(), fault=fault)


def host_install(args):
    if os.geteuid() != 0 or args != ['--operator-confirmed-writers-frozen']:
        raise ValueError('root and explicit operator freeze acknowledgement required')
    # This fixed local check does not prove the external writer freeze.
    machine = os.open('/etc/machine-id', os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(machine)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or hashlib.sha256(os.read(machine, 4096)).hexdigest() != MACHINE_SHA256:
            raise ValueError('host identity mismatch')
    finally:
        os.close(machine)
    stage = os.lstat(HOST_STAGE)
    if not stat.S_ISDIR(stage.st_mode) or stage.st_uid != 0 or stage.st_mode & 0o077:
        raise ValueError('unsafe helper stage')
    install('/root', HOST_STAGE / 'getprio-runtime-lock.py', target='getprio-runtime-lock', owner=0)


if __name__ == '__main__':
    try:
        host_install(sys.argv[1:])
    except (OSError, ValueError) as error:
        print('Lock installation refused:', error, file=sys.stderr)
        sys.exit(1)

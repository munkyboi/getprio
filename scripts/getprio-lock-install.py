#!/usr/bin/env python3
"""Proposed lock installation mechanics; privileged activation remains held.

No host freeze verifier exists yet. The public entry point therefore refuses
before writing. The private fixture below exercises ordering, not host safety.
"""
import hashlib
import os
import pathlib
import stat
import sys

HELPER_SHA256 = '632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf'
COMPLETE = b'getprio-runtime-lock-v1\n'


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


def private_install(root, helper, *, fault=None):
    """Exercise retained-state installation in an owned nonroot directory."""
    if os.geteuid() == 0:
        raise ValueError('private installer refuses root')
    root = pathlib.Path(root)
    if not root.is_absolute() or pathlib.Path(os.path.realpath(root)) != root:
        raise ValueError('fixture root must be canonical')
    st = os.lstat(root)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
        raise ValueError('unsafe fixture root')
    fd = os.open(helper, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
            raise ValueError('unsafe helper')
        data = os.read(fd, 1024 * 1024 + 1)
    finally:
        os.close(fd)
    if hashlib.sha256(data).hexdigest() != HELPER_SHA256:
        raise ValueError('helper digest mismatch')
    parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.mkdir('runtime', 0o700, dir_fd=parent)
        os.fsync(parent)
        directory = os.open('runtime', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            create_file(directory, 'installation.pending', b'fixture install in progress\n')
            create_file(directory, 'writer.lock', b'')
            if fault == 'after-lock':
                os._exit(73)
            create_file(directory, 'getprio-runtime-lock.py', data)
            create_file(directory, 'installation.complete', COMPLETE)
            if fault == 'after-complete':
                os._exit(74)
            os.unlink('installation.pending', dir_fd=directory)
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        os.close(parent)


if __name__ == '__main__':
    print('Installation held: independently verified writer freeze is not implemented', file=sys.stderr)
    sys.exit(1)

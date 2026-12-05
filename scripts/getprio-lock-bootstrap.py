#!/usr/bin/env python3
"""Private fixture for bootstrapping a durable shared lock; never run on host.

The real host installer and writer freeze are deliberately not enabled here.
An interrupted bootstrap retains its directory and requires operator review.
"""
import argparse
import hashlib
import os
import pathlib
import signal
import stat
import sys

HELPER_SHA256 = '632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf'


def write_new(directory_fd, name, data):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory_fd)
    try:
        os.fchmod(fd, 0o600)
        view = memoryview(data)
        while view:
            count = os.write(fd, view)
            if count <= 0:
                raise OSError('short fixture write')
            view = view[count:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(directory_fd)


def bootstrap(root, helper, fault=None):
    if os.geteuid() == 0:
        raise ValueError('root execution is not enabled')
    root = pathlib.Path(root)
    if not root.is_absolute() or pathlib.Path(os.path.realpath(root)) != root:
        raise ValueError('fixture root must be canonical')
    info = os.lstat(root)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError('unsafe private fixture root')
    source = pathlib.Path(helper)
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        source_info = os.fstat(fd)
        if not stat.S_ISREG(source_info.st_mode) or source_info.st_size > 1024 * 1024:
            raise ValueError('unsafe helper source')
        data = os.read(fd, 1024 * 1024 + 1)
    finally:
        os.close(fd)
    if hashlib.sha256(data).hexdigest() != HELPER_SHA256:
        raise ValueError('helper digest mismatch')
    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # Existing writers do not inspect the bootstrap marker. Operators must
        # freeze all writers before any future host installation; fixture only.
        os.mkdir('runtime', 0o700, dir_fd=root_fd)
        os.fsync(root_fd)
        if fault == 'after-mkdir':
            os._exit(72)
        runtime_fd = os.open('runtime', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
        try:
            write_new(runtime_fd, 'installation.pending', b'fixture installation in progress\n')
            write_new(runtime_fd, 'writer.lock', b'')
            if fault == 'after-lock':
                os._exit(73)
            if fault == 'hang-after-lock':
                while True:
                    signal.pause()
            write_new(runtime_fd, 'getprio-runtime-lock.py', data)
            write_new(runtime_fd, 'installation.complete', b'getprio-runtime-lock-v1\n')
            if fault == 'after-complete':
                os._exit(74)
            os.unlink('installation.pending', dir_fd=runtime_fd)
            os.fsync(runtime_fd)
        finally:
            os.close(runtime_fd)
    finally:
        os.close(root_fd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--fixture-root', required=True)
    parser.add_argument('--fixture-fault', choices=['after-mkdir', 'after-lock', 'after-complete', 'hang-after-lock'])
    args = parser.parse_args()
    bootstrap(args.fixture_root, pathlib.Path(__file__).with_name('getprio-runtime-lock.py'), args.fixture_fault)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as error:
        print('Fixture bootstrap refused:', error, file=sys.stderr)
        sys.exit(1)

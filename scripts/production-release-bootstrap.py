#!/usr/bin/env python3
"""Verify the installed Node bootstrap chain under the inherited writer lock.

The Python interpreter, system libraries, baseline creation and external writer
freeze remain installation prerequisites. This program is not yet wired to a
workflow and must not be installed or executed on production until reviewed.
"""
import hashlib
import json
import os
import pathlib
import re
import stat
import sys

LOCK = pathlib.Path('/root/getprio-runtime-lock')
MACHINE = 'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94'
PROGRAMS = ('production-release-bootstrap.py', 'production-release-command.cjs', 'production-release-entrypoint.cjs',
            'production-release-launcher.cjs', 'production-runtime-closure.cjs', 'production-deploy-preflight.cjs',
            'production-static-transaction.cjs', 'production-release-coordinator.cjs', 'production-backend-bridge.cjs')


def protected_file(path, maximum, owner=0):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > maximum:
            raise ValueError('unsafe bootstrap input')
        data = b''
        while len(data) < info.st_size:
            chunk = os.read(fd, min(65536, info.st_size - len(data)))
            if not chunk: raise ValueError('bootstrap input changed')
            data += chunk
        return data, info
    finally:
        os.close(fd)


def verify_programs(directory, records, owner=0):
    if not isinstance(records, list): raise ValueError('invalid baseline')
    for name in PROGRAMS:
        file = directory / name
        matches = [record for record in records if isinstance(record, dict) and record.get('path') == str(file)]
        if len(matches) != 1: raise ValueError('bootstrap not attested')
        record = matches[0]
        data, metadata = protected_file(file, 4 * 1024 * 1024, owner)
        if (record.get('type') != 'file' or record.get('links') != 1 or record.get('size') != len(data) or
                record.get('mode') != stat.S_IMODE(metadata.st_mode) or record.get('sha256') != hashlib.sha256(data).hexdigest()): raise ValueError('bootstrap changed')


NODE = '/usr/bin/node'


def verify_node(records):
    node = pathlib.Path(NODE).resolve(strict=True)
    matches = [record for record in records if isinstance(record, dict) and record.get('path') == str(node)]
    if len(matches) != 1: raise ValueError('Node not attested')
    fd = os.open(node, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > 512 * 1024 * 1024: raise ValueError('unsafe Node')
        digest = hashlib.sha256()
        count = 0
        while True:
            data = os.read(fd, 65536)
            if not data: break
            count += len(data)
            if count > info.st_size: raise ValueError('Node changed')
            digest.update(data)
        record = matches[0]
        if (count != info.st_size or record.get('type') != 'file' or record.get('links') != 1 or
                record.get('size') != count or record.get('mode') != stat.S_IMODE(info.st_mode) or record.get('sha256') != digest.hexdigest()): raise ValueError('Node changed')
    finally:
        os.close(fd)


def validate_request(id_value, target, digest, fd):
    if not re.fullmatch(r'[a-f0-9]{24}', id_value) or not re.fullmatch(r'[a-f0-9]{40}', target) or not re.fullmatch(r'[a-f0-9]{64}', digest) or not 3 <= fd <= 1024 or os.geteuid() != 0:
        raise ValueError('invalid request')
    if pathlib.Path(__file__) != LOCK / 'production-release-bootstrap.py': raise ValueError('fixed entrypoint required')
    for directory in (pathlib.Path('/'), pathlib.Path('/root'), LOCK):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & (0o077 if directory == LOCK else 0o022): raise ValueError('unsafe ancestor')
    machine, _ = protected_file('/etc/machine-id', 128)
    if hashlib.sha256(machine).hexdigest() != MACHINE: raise ValueError('host mismatch')


def validate_lock(fd):
    opened = os.fstat(fd); named = (LOCK / 'writer.lock').lstat()
    if (not stat.S_ISREG(opened.st_mode) or not stat.S_ISREG(named.st_mode) or opened.st_uid != 0 or named.st_uid != 0 or
            opened.st_nlink != 1 or named.st_nlink != 1 or stat.S_IMODE(opened.st_mode) != 0o600 or stat.S_IMODE(named.st_mode) != 0o600 or
            (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino)): raise ValueError('lock mismatch')
    data = pathlib.Path('/proc/self/fdinfo/' + str(fd)).read_text()
    locks = re.findall(r'^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s+0\s+EOF\s*$', data, re.MULTILINE)
    if locks != [str(opened.st_ino)]: raise ValueError('exclusive lock required')
    complete, ci = protected_file(LOCK / 'installation.complete', 128)
    pending, pi = protected_file(LOCK / 'operation.pending', 1024)
    if stat.S_IMODE(ci.st_mode) != 0o600 or stat.S_IMODE(pi.st_mode) != 0o600 or complete != b'getprio-runtime-lock-v1\n' or not pending or os.path.lexists(LOCK / 'installation.pending'):
        raise ValueError('lock marker mismatch')


def validate(id_value, target, digest, fd):
    validate_request(id_value, target, digest, fd)
    validate_lock(fd)
    baseline_fd = os.open(LOCK / 'production-runtime-baseline.json', os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(baseline_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 64 * 1024 * 1024: raise ValueError('unsafe baseline')
        with os.fdopen(os.dup(baseline_fd), 'rb') as stream: records = json.load(stream)
        verify_programs(LOCK, records)
        verify_node(records)
        return baseline_fd
    except BaseException:
        os.close(baseline_fd)
        raise


def main():
    if len(sys.argv) != 4: raise ValueError('invalid request')
    lock_fd = int(os.environ.get('GETPRIO_RUNTIME_LOCK_FD', '-1'))
    baseline_fd = validate(*sys.argv[1:], lock_fd)
    os.set_inheritable(baseline_fd, True)
    os.set_inheritable(lock_fd, True)
    env = {'PATH': '/usr/bin:/bin', 'HOME': '/root', 'PM2_HOME': '/root/.pm2',
           'GETPRIO_RUNTIME_LOCK_FD': str(lock_fd), 'GETPRIO_BOOTSTRAP_FD': str(baseline_fd)}
    args = [bytes.fromhex(value).hex() for value in sys.argv[1:]]
    os.execve(NODE, [NODE, str(LOCK / 'production-release-command.cjs'), *args], env)


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Protected release bootstrap unavailable; retain pending state', file=sys.stderr)
        sys.exit(1)

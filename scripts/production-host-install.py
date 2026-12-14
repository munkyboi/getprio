#!/usr/bin/env python3
"""Install reviewed production programs under the existing runtime lock.

The staged installer itself and OS interpreter must arrive by a trusted channel.
All other writers must be frozen. Failure retains the wrapper pending marker;
this command never overwrites existing programs or establishes baselines.
"""
import hashlib
import os
import pathlib
import re
import stat
import sys

STAGE = pathlib.Path('/root/getprio-host-stage')
LOCK = pathlib.Path('/root/getprio-runtime-lock')
MACHINE = 'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94'
MANIFEST = {
    'production-release-bootstrap.py': 'bc54fe3b70c0ff7ea6f75423a1043f962863c07d80bec6fb8d2eb4ff96fd244b',
    'production-release-command.cjs': 'd13674dda9c5c409afcff8a52265b1c50ee4ce0f1b46598317e7ab14a79de33a',
    'production-release-entrypoint.cjs': '0512f7ddf599f0113530a763a7ba57d662bb8d028f37ef00022db043c1059867',
    'production-release-launcher.cjs': 'b40bb721027af2769591384f3b46291a49ed8d7fbbd870092c1d2486cb1bb269',
    'production-runtime-closure.cjs': '1a3a0ef75f885ea4a5e2de698aaf431bd8aaf461c2c48ff6231a2deba417eec3',
    'production-deploy-preflight.cjs': 'ded2c6681d47182077182d9f9495ee07c2ef102484491cc83c03748e00a0c865',
    'production-static-transaction.cjs': '06ceadbb8946968f30fa1fd10b6025581fe05140725d4cb3d7533c54d18439a0',
    'production-release-coordinator.cjs': '3bd75d1bf23ad3c136fa0fe67d1cb8073cb97afe53ca9f2fb732d64473cc598f',
    'production-backend-bridge.cjs': '447c66b0d83936a8ab6d9879c0b367d10f107517b83849050135f976c6b4c481',
    'production-backend-adapter.py': 'cf5bbf21812940b56c0bbf1484604fe833de2150dd41efac7536747358bae5e3',
    'production-release-pm2.py': '741924147218b138e544143dd6c96c5e6b197efab44cad3c505d5285f6356a1d',
    'production-source-stage.py': 'f4c037ac35ffe40b920c767791be783fb8c4c17f650444050399e97a873b169e',
    'production-static-stage.py': '3fd12ebf4cd4e557e88361a4da46fad38bddb7353fff8606efe263c4f3c76de1',
    'production-stage-verifier.py': 'edb6c34979e460ac593468f6e298ce8b6bdf225ae915baaff7f28b2fd48ac2f4',
    'maintenance-622-bounded.py': '0715bd85629e923a9e451ec2748002370caa534283b452ec94a95353a0bd743a',
    'production-source-install.py': '902063b57d4241846493c211f499d542aa939774e674aa6248f6bac11907281a',
    'production-source-bundle-import.py': '3e455ba100cc77156d19dfdb1e64fc1bd1e12c8afd92144fbafe2c1e109ecedc',
    'production-source-baseline-init.py': '8033668f4d6880192db9b77dbb706322d78da89237fa5d11fb42ace18e30da2e',
    'production-source-install-recovery.py': '422ba0f661b34a1c99acecf3bb6c176fff7643b3baab05533ce4537a0e9fe966',
}


def read_private(directory, name, owner=0, *, private=False, limit=4 * 1024 * 1024):
    fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or info.st_mode & 0o022 or (private and stat.S_IMODE(info.st_mode) != 0o600) or info.st_size > limit:
            raise ValueError('unsafe staged program')
        with os.fdopen(os.dup(fd), 'rb') as stream:
            data = stream.read(limit + 1)
        if len(data) != info.st_size: raise ValueError('staged program changed')
        return data
    finally:
        os.close(fd)


def install(stage, target, manifest, guard, owner=0):
    guard()
    for directory in (stage, target):
        item = directory.lstat()
        if not stat.S_ISDIR(item.st_mode) or item.st_uid != owner or stat.S_IMODE(item.st_mode) != 0o700:
            raise ValueError('unsafe installation directory')
    payload = {}
    for name, digest in manifest.items():
        if pathlib.PurePath(name).name != name: raise ValueError('invalid program name')
        data = read_private(stage, name, owner)
        if hashlib.sha256(data).hexdigest() != digest: raise ValueError('staged program mismatch')
        payload[name] = data
    parent = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if any(os.path.lexists(target / name) for name in payload): raise ValueError('program already exists')
        for name, data in payload.items():
            guard()
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
            try:
                os.fchmod(fd, 0o600)
                view = memoryview(data)
                while view:
                    written = os.write(fd, view)
                    if written <= 0: raise OSError('program write failed')
                    view = view[written:]
                os.fsync(fd)
            finally:
                os.close(fd)
            os.fsync(parent)
        guard()
    finally:
        os.close(parent)


def production_guard():
    if os.geteuid() != 0 or not sys.flags.isolated or pathlib.Path(__file__) != STAGE / 'production-host-install.py':
        raise ValueError('fixed isolated installer required')
    for directory in (pathlib.Path('/'), pathlib.Path('/root'), STAGE, LOCK):
        item = directory.lstat()
        if not stat.S_ISDIR(item.st_mode) or item.st_uid != 0 or item.st_mode & (0o077 if directory in (STAGE, LOCK) else 0o022):
            raise ValueError('unsafe installation ancestor')
    machine = read_private(pathlib.Path('/etc'), 'machine-id', limit=128)
    if hashlib.sha256(machine).hexdigest() != MACHINE: raise ValueError('host mismatch')
    fd = int(os.environ['GETPRIO_RUNTIME_LOCK_FD'])
    opened = os.fstat(fd); named = (LOCK / 'writer.lock').lstat()
    if not stat.S_ISREG(opened.st_mode) or opened.st_uid != 0 or opened.st_nlink != 1 or stat.S_IMODE(opened.st_mode) != 0o600 or (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino):
        raise ValueError('writer lock mismatch')
    locks = pathlib.Path('/proc/self/fdinfo/' + str(fd)).read_text()
    if not re.search(r'^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[0-9a-f]+:[0-9a-f]+:' + str(opened.st_ino) + r'\s+0\s+EOF\s*$', locks, re.MULTILINE):
        raise ValueError('writer lock required')
    if read_private(LOCK, 'installation.complete', private=True, limit=128) != b'getprio-runtime-lock-v1\n' or os.path.lexists(LOCK / 'installation.pending') or not read_private(LOCK, 'operation.pending', private=True, limit=1024):
        raise ValueError('pending installation guard required')
    helper = read_private(LOCK, 'getprio-runtime-lock.py')
    if hashlib.sha256(helper).hexdigest() != '632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf':
        raise ValueError('runtime lock helper mismatch')


if __name__ == '__main__':
    try:
        if len(sys.argv) != 1: raise ValueError('arguments not accepted')
        install(STAGE, LOCK, MANIFEST, production_guard)
        print('Protected programs installed; pending retained by wrapper on uncertainty')
    except Exception:
        print('Protected installation unavailable; retain pending state', file=sys.stderr)
        sys.exit(1)

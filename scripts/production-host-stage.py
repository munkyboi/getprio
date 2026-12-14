#!/usr/bin/env python3
"""Stage the reviewed installer bundle; caller must authenticate this script.

The stage is new-only and never executes staged files. Host installation and
all writers require independent review and freeze. Interrupted state is retained.
"""
import hashlib
import io
import os
import pathlib
import stat
import sys
import tarfile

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
    'production-host-install.py': 'dee5724142ba8d1b7ebfadd7ab7a6a648c5fd8031b8ae229c1ee468d7ba87543',
}
MAX_FILE = 4 * 1024 * 1024
MAX_ARCHIVE = 32 * 1024 * 1024


def stage_bundle(raw, parent, manifest, owner=0):
    if len(raw) > MAX_ARCHIVE: raise ValueError('archive too large')
    info = parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077:
        raise ValueError('unsafe stage parent')
    payload = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as archive:
        for item in archive:
            if item.name not in manifest or item.name in payload or not item.isfile() or item.size > MAX_FILE:
                raise ValueError('invalid archive entry')
            stream = archive.extractfile(item)
            if stream is None: raise ValueError('missing archive content')
            data = stream.read(MAX_FILE + 1)
            if len(data) != item.size or hashlib.sha256(data).hexdigest() != manifest[item.name]:
                raise ValueError('archive content mismatch')
            payload[item.name] = data
    if set(payload) != set(manifest): raise ValueError('incomplete archive')
    root = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.mkdir('getprio-host-stage', 0o700, dir_fd=root)
        os.fsync(root)
        stage = os.open('getprio-host-stage', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
        try:
            os.fchmod(stage, 0o700)
            for name, data in payload.items():
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=stage)
                try:
                    os.fchmod(fd, 0o600)
                    view = memoryview(data)
                    while view:
                        count = os.write(fd, view)
                        if count <= 0: raise OSError('stage write failed')
                        view = view[count:]
                    os.fsync(fd)
                finally:
                    os.close(fd)
            os.fsync(stage)
        finally:
            os.close(stage)
    finally:
        os.close(root)


def main():
    if os.geteuid() != 0 or not sys.flags.isolated or len(sys.argv) != 1:
        raise ValueError('fixed isolated invocation required')
    for directory in (pathlib.Path('/'), pathlib.Path('/root')):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe ancestor')
    fd = os.open('/etc/machine-id', os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > 128:
            raise ValueError('unsafe identity')
        machine = os.read(fd, 129)
    finally:
        os.close(fd)
    if hashlib.sha256(machine).hexdigest() != MACHINE: raise ValueError('host mismatch')
    raw = sys.stdin.buffer.read(MAX_ARCHIVE + 1)
    stage_bundle(raw, pathlib.Path('/root'), MANIFEST)
    print('Reviewed program stage created; installation not started')


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Program staging unavailable; preserve any stage for review', file=sys.stderr)
        sys.exit(1)

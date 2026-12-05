#!/usr/bin/env python3
"""Bounded Vendor static publication with explicit host and hash preconditions.

The caller must freeze all writers. Publish only absent content-addressed assets,
then atomically swap index. Old assets are deliberately retained. A private
before-image and marker remain for operator-directed recovery on any failure.
Production mode is unreviewed and MUST NOT be used until independently approved.
"""
import argparse
import fcntl
import hashlib
import os
import pathlib
import re
import stat
import tempfile


def digest(data):
    return hashlib.sha256(data).hexdigest()


def syncdir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def regular(path, owner=None, private=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("not a regular file")
        if owner is not None and (info.st_uid != owner or info.st_mode & (0o077 if private else 0o022)):
            raise ValueError("unsafe file owner or mode")
        with os.fdopen(fd, 'rb', closefd=False) as handle:
            return handle.read()
    finally:
        os.close(fd)


def checked_dir(path, owner=None, private=False):
    obj = pathlib.Path(path)
    info = obj.lstat()
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise ValueError("unsafe directory")
    if owner is not None and (info.st_uid != owner or info.st_mode & (0o077 if private else 0o022)):
        raise ValueError('unsafe directory owner or mode')
    return obj


def exclusive_write(path, data, mode=0o644):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, 'wb', closefd=False) as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    finally:
        os.close(fd)
    syncdir(path.parent)


def atomic_replace(directory, name, data, mode=0o644):
    fd, temporary = tempfile.mkstemp(prefix='.vendor-release-', dir=directory)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb') as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, directory / name)
        syncdir(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def validate_root(root):
    # A separate reviewed host adapter is required before any production use.
    resolved = pathlib.Path(root).resolve(strict=True)
    synthetic_parent = pathlib.Path('/tmp').resolve()
    if os.geteuid() == 0 or resolved.parent != synthetic_parent or not resolved.name.startswith('getprio-vendor-static-test-'):
        raise ValueError('synthetic non-root test directory required')
    if resolved.stat().st_uid != os.geteuid() or resolved.stat().st_mode & 0o077:
        raise ValueError('private test root required')
    return resolved


def production_layout(machine_sha, writers_frozen):
    if os.geteuid() != 0 or not writers_frozen or not re.fullmatch(r'[a-f0-9]{64}', machine_sha or ''):
        raise ValueError('root, host fingerprint and writer freeze required')
    identity = regular(pathlib.Path('/etc/machine-id'), owner=0)
    if digest(identity) != machine_sha:
        raise ValueError('host fingerprint mismatch')
    # These paths are deliberately fixed; no caller-supplied production paths.
    for component in ('/var', '/var/www', '/var/www/getprio', '/var/www/getprio/frontend', '/root'):
        checked_dir(component, owner=0)
    target = checked_dir('/var/www/getprio/frontend/dist-vendor', owner=0)
    stage = checked_dir('/var/www/getprio/frontend/.vendor-623-stage', owner=0, private=True)
    state = checked_dir('/root/.getprio-vendor-623', owner=0, private=True)
    if target.stat().st_dev != stage.stat().st_dev:
        raise ValueError('staging and target must share a filesystem')
    return target, stage, state, pathlib.Path('/root/.getprio-vendor-static.lock')


def execute(root, action, old_sha, new_sha, manifest_sha, mode='synthetic', machine_sha='', writers_frozen=False):
    if mode == 'production':
        if root != '-':
            raise ValueError('production does not accept a root path')
        target, stage, state, lock_path = production_layout(machine_sha, writers_frozen)
        owner = 0
    elif mode == 'synthetic':
        root = validate_root(root)
        target = checked_dir(root / 'target')
        stage = checked_dir(root / 'stage')
        state = checked_dir(root / 'state')
        lock_path = root / 'publication.lock'
        owner = None
    else:
        raise ValueError('invalid mode')
    for value in (old_sha, new_sha, manifest_sha):
        if not re.fullmatch(r'[a-f0-9]{64}', value or ''):
            raise ValueError('full SHA-256 required')
    assets = checked_dir(target / 'assets', owner=owner)
    staged_assets = checked_dir(stage / 'assets', owner=owner, private=owner is not None)
    lock = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or (owner is not None and (info.st_uid != owner or info.st_mode & 0o077)):
            raise ValueError('unsafe lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if os.stat(lock_path, follow_symlinks=False).st_ino != info.st_ino:
            raise ValueError('lock replaced')
        before = state / 'index.before'
        marker = state / 'pending'
        current = regular(target / 'index.html', owner=owner)
        candidate = regular(stage / 'index.html', owner=owner, private=owner is not None)
        if digest(candidate) != new_sha:
            raise ValueError('candidate index hash mismatch')
        if action == 'rollback':
            if regular(marker, owner=owner, private=owner is not None) != (old_sha + '\n' + new_sha + '\n').encode():
                raise ValueError('marker mismatch')
            saved = regular(before, owner=owner, private=owner is not None)
            if digest(saved) != old_sha or digest(current) not in (old_sha, new_sha):
                raise ValueError('rollback source drift')
            atomic_replace(target, 'index.html', saved)
            return
        if digest(current) != old_sha:
            raise ValueError('live index drift')
        # Every candidate asset is checked against its SHA-bearing manifest.
        manifest = regular(stage / 'assets.sha256', owner=owner, private=owner is not None)
        if digest(manifest) != manifest_sha:
            raise ValueError('asset manifest hash mismatch')
        lines = manifest.decode('ascii').splitlines()
        parsed = []
        for line in lines:
            match = re.fullmatch(r'([a-f0-9]{64})  ([A-Za-z0-9._-]+)', line)
            if not match:
                raise ValueError('invalid asset manifest')
            expected, name = match.groups()
            data = regular(staged_assets / name, owner=owner, private=owner is not None)
            if digest(data) != expected:
                raise ValueError('staged asset hash mismatch')
            parsed.append((name, data))
        if len({name for name, _ in parsed}) != len(parsed):
            raise ValueError('duplicate assets')
        index_text = candidate.decode('utf8')
        references = re.findall(r'''(?:src|href)=["']/assets/([A-Za-z0-9._-]+)["']''', index_text)
        if not references or not set(references).issubset({name for name, _ in parsed}):
            raise ValueError('index asset references are not in the manifest')
        # Detect all collisions before making any writes, not midway through publication.
        for name, data in parsed:
            dest = assets / name
            if (dest.exists() or dest.is_symlink()) and digest(regular(dest, owner=owner)) != digest(data):
                raise ValueError('existing asset differs')
        exclusive_write(before, current, 0o600)
        exclusive_write(marker, (old_sha + '\n' + new_sha + '\n').encode(), 0o600)
        for name, data in parsed:
            dest = assets / name
            if dest.exists() or dest.is_symlink():
                if digest(regular(dest, owner=owner)) != digest(data):
                    raise ValueError('existing asset differs')
                continue
            # Link a synced temporary file into place without overwriting.
            fd, temp = tempfile.mkstemp(prefix='.vendor-release-', dir=assets)
            try:
                os.fchmod(fd, 0o644)
                with os.fdopen(fd, 'wb') as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.link(temp, dest, follow_symlinks=False)
                syncdir(assets)
            finally:
                os.unlink(temp)
        # Verify again just before the one visible switch.
        if digest(regular(target / 'index.html', owner=owner)) != old_sha:
            raise ValueError('live index drift')
        atomic_replace(target, 'index.html', candidate)
    finally:
        os.close(lock)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['publish', 'rollback'])
    parser.add_argument('root')
    parser.add_argument('old_sha')
    parser.add_argument('new_sha')
    parser.add_argument('manifest_sha')
    parser.add_argument('--mode', choices=['synthetic', 'production'], default='synthetic')
    parser.add_argument('--machine-sha', default='')
    parser.add_argument('--writers-frozen', action='store_true')
    args = parser.parse_args()
    execute(args.root, args.action, args.old_sha, args.new_sha, args.manifest_sha,
            mode=args.mode, machine_sha=args.machine_sha, writers_frozen=args.writers_frozen)

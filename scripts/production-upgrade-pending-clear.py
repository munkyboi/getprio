#!/usr/bin/env python3
"""Held operation-specific pending reconciliation; trusted callbacks required."""
import hashlib
import json
import os
import pathlib
import re
import stat

OLD = {
    'production-release-launcher.cjs': 'b40bb721027af2769591384f3b46291a49ed8d7fbbd870092c1d2486cb1bb269',
    'production-backend-bridge.cjs': '447c66b0d83936a8ab6d9879c0b367d10f107517b83849050135f976c6b4c481',
    'production-backend-adapter.py': 'cf5bbf21812940b56c0bbf1484604fe833de2150dd41efac7536747358bae5e3',
    'production-release-pm2.py': '741924147218b138e544143dd6c96c5e6b197efab44cad3c505d5285f6356a1d',
    'maintenance-622-bounded.py': '0715bd85629e923a9e451ec2748002370caa534283b452ec94a95353a0bd743a',
    'production-source-install-recovery.py': '422ba0f661b34a1c99acecf3bb6c176fff7643b3baab05533ce4537a0e9fe966',
}


PENDING = 'operation.pending'
MANIFEST = 'manifest.json'
BOUNDARY_ERROR = 'exclusive boundary required'

def private_file(parent, name, owner, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > limit:
            raise ValueError('unsafe operation evidence')
        with os.fdopen(os.dup(fd), 'rb') as stream: data = stream.read(limit + 1)
        if len(data) != info.st_size: raise ValueError('operation evidence changed')
        return data, (info.st_dev, info.st_ino, info.st_ctime_ns)
    finally:
        os.close(fd)


def verify_evidence(parent, journal, owner, expected_old):
    anchor, _ = private_file(journal, 'caller-anchor', owner, 128)
    manifest_data, _ = private_file(journal, MANIFEST, owner, 65536)
    recovered, _ = private_file(journal, 'recovered', owner, 128)
    baseline, _ = private_file(parent, 'production-runtime-baseline.json', owner, 64 * 1024 * 1024)
    backup, _ = private_file(journal, 'old-baseline', owner, 64 * 1024 * 1024)
    if recovered != b'verified\n' or anchor != hashlib.sha256(manifest_data).hexdigest().encode() + b'\n' or baseline != backup:
        raise ValueError('recovery evidence mismatch')
    manifest = json.loads(manifest_data)
    if set(manifest.get('names', [])) != set(expected_old) or manifest.get('old') != expected_old or hashlib.sha256(baseline).hexdigest() != manifest.get('oldBaseline'):
        raise ValueError('original baseline mismatch')
    expected_entries = {'caller-anchor', MANIFEST, 'recovered', 'old-baseline'} | {'old.' + item for item in expected_old}
    if set(os.listdir(journal)) != expected_entries: raise ValueError('unexpected journal state')
    for item, digest in expected_old.items():
        current, _ = private_file(parent, item, owner, 4 * 1024 * 1024)
        saved, _ = private_file(journal, 'old.' + item, owner, 4 * 1024 * 1024)
        if hashlib.sha256(current).hexdigest() != digest or current != saved: raise ValueError('original program mismatch')


def finish(parent, journal, name, jinfo, pending, identity, owner, boundary):
    again, named = private_file(parent, PENDING, owner, 1024)
    current_journal = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if again != pending or named != identity or (current_journal.st_dev, current_journal.st_ino) != (jinfo.st_dev, jinfo.st_ino):
        raise ValueError('operation changed')
    # Synchronize evidence before removing the single matched marker.
    for item in ('caller-anchor', MANIFEST, 'recovered', 'old-baseline'):
        evidence = os.open(item, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=journal)
        try: os.fsync(evidence)
        finally: os.close(evidence)
    os.fsync(journal); os.fsync(parent)
    if boundary() is not True: raise ValueError(BOUNDARY_ERROR)
    final = os.stat(PENDING, dir_fd=parent, follow_symlinks=False)
    if (final.st_dev, final.st_ino, final.st_ctime_ns) != identity: raise ValueError('pending marker changed')
    os.unlink(PENDING, dir_fd=parent)
    os.fsync(parent)
    return 'cleared'


def reconcile(directory, identifier, boundary, verify, *, expected_pending, owner=0, expected_old=OLD):
    if not isinstance(identifier, str) or not re.fullmatch(r'[a-f0-9]{24}', identifier) or not callable(boundary) or not callable(verify) or not isinstance(expected_pending, tuple) or len(expected_pending)!=3 or any(not isinstance(x,int) or x<0 for x in expected_pending):
        raise ValueError('invalid reconciliation request')
    if boundary() is not True: raise ValueError(BOUNDARY_ERROR)
    directory = pathlib.Path(directory)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700 or directory.resolve(strict=True) != directory:
        raise ValueError('unsafe operation directory')
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    journal = -1
    try:
        opened = os.fstat(parent)
        if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino): raise ValueError('operation directory changed')
        pending, identity = private_file(parent, PENDING, owner, 1024)
        if identity != expected_pending or pending != b'Runtime operation requires quiescence verification after interruption.\n': raise ValueError('pending marker mismatch')
        name = 'upgrade.' + identifier
        journal = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        jinfo = os.fstat(journal)
        if not stat.S_ISDIR(jinfo.st_mode) or jinfo.st_uid != owner or stat.S_IMODE(jinfo.st_mode) != 0o700 or jinfo.st_dev != opened.st_dev:
            raise ValueError('unsafe operation journal')
        verify_evidence(parent, journal, owner, expected_old)
        if verify() is not True: raise ValueError('recovery verification required')
        if boundary() is not True: raise ValueError(BOUNDARY_ERROR)
        return finish(parent, journal, name, jinfo, pending, identity, owner, boundary)
    finally:
        if journal >= 0: os.close(journal)
        os.close(parent)


if __name__ == '__main__':
    raise SystemExit('Pending reconciliation requires an authenticated locked caller')

#!/usr/bin/env python3
"""Compose observed-source import with live-tree baseline initialization.

Protected program installation, Git executable provenance and a freeze of all
writers are prerequisites outside this operation. CLI remains held until they
are established. Failures retain the runtime wrapper's pending marker.
"""
import os
import pathlib
import stat
import subprocess
import sys

ALLOWED_CONFIG = frozenset(('core.repositoryformatversion', 'core.filemode', 'core.bare',
    'core.logallrefupdates', 'core.hookspath', 'remote.origin.url', 'remote.origin.fetch',
    'branch.main.remote', 'branch.main.merge'))


def verify_repository(root, git, owner=0):
    directory = root / '.git'
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022:
        raise ValueError('unsafe Git directory')
    count = 0
    def fail_walk(_error):
        raise ValueError('Git directory unreadable')
    for base, dirs, files in os.walk(directory, followlinks=False, onerror=fail_walk):
        for name in dirs + files:
            count += 1
            if count > 100000: raise ValueError('Git directory too large')
            path = pathlib.Path(base) / name
            item = path.lstat()
            if item.st_uid != owner or item.st_mode & 0o022 or not (stat.S_ISDIR(item.st_mode) or stat.S_ISREG(item.st_mode)):
                raise ValueError('unsafe Git entry')
            if stat.S_ISREG(item.st_mode) and item.st_nlink != 1:
                raise ValueError('linked Git entry')
    for name in ('objects/info/alternates', 'objects/info/http-alternates', 'config.worktree'):
        if os.path.lexists(directory / name): raise ValueError('unsupported Git configuration')
    config = (directory / 'config').lstat()
    if not stat.S_ISREG(config.st_mode) or config.st_size > 65536:
        raise ValueError('unsafe Git configuration')
    env = {'PATH':'/usr/bin:/bin', 'HOME':'/nonexistent', 'GIT_CONFIG_NOSYSTEM':'1', 'GIT_CONFIG_GLOBAL':'/dev/null'}
    result = subprocess.run([str(git), '-C', str(root), 'config', '--no-includes', '--local', '--name-only', '--list'],
                            env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15, check=True)
    if len(result.stdout) > 65536: raise ValueError('Git configuration too large')
    keys = result.stdout.decode('ascii').lower().splitlines()
    if any(key not in ALLOWED_CONFIG for key in keys): raise ValueError('unsupported Git configuration')


def install(root, lock, bundle, verifier, importer, initializer, owner=0):
    """Caller must install trusted modules, freeze writers and hold pending lock."""
    verifier._locked_production()
    info = lock.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700 or bundle != lock / 'observed-source.bundle':
        raise ValueError('unsafe source installation path')
    git = verifier.trusted_git()
    verify_repository(root, git, owner)
    if os.path.lexists(lock / 'production-source-baseline.json'):
        raise ValueError('source baseline already exists')
    importer.import_bundle(root, bundle, owner=owner)
    verifier._locked_production()
    verify_repository(root, git, owner)
    initializer.initialize(lock, importer.COMMIT,
        lambda commit: verifier.assert_staged_backend_matches(root, commit, root / 'backend/src'), owner=owner)
    verifier._locked_production()


if __name__ == '__main__':
    print('Source installation remains held; retain pending state', file=sys.stderr)
    sys.exit(1)

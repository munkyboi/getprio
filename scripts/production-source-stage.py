#!/usr/bin/env python3
"""Materialize exact Git blobs into new private release stages under the lock.

Unmounted until a trusted caller binds target and verifies executable closure.
No checkout, migration, production service change or release is performed.
"""
import importlib.util
import os
import pathlib
import re
import stat
import subprocess
import sys

ROOT = pathlib.Path('/var/www/getprio')
LOCK_ROOT = pathlib.Path('/root/getprio-runtime-lock')
SHA = re.compile(r'^[a-f0-9]{40}$')
IDENT = re.compile(r'^[a-f0-9]{24}$')
MAX_FILE = 64 * 1024 * 1024
MAX_TOTAL = 512 * 1024 * 1024
MAX_FILES = 100000
SCHEMA_SCRIPTS = frozenset(('scripts/production-schema-check.cjs', 'scripts/production-deploy-preflight.cjs'))


def _components(name):
    parts = name.split('/')
    if len(name.encode('utf8')) > 1024 or len(parts) > 32 or any(p in ('.', '..') or not re.fullmatch(r'[A-Za-z0-9._@+ -]{1,255}', p) for p in parts):
        raise ValueError('invalid source path')
    return [bytes.fromhex(part.encode('ascii').hex()).decode('ascii') for part in parts]


def _mkdirs(root_fd, parts, budget):
    fd = os.dup(root_fd)
    try:
        for part in parts:
            try:
                os.mkdir(part, 0o755, dir_fd=fd)
                budget[0] += 1
                if budget[0] > MAX_FILES: raise ValueError('too many source entries')
            except FileExistsError: pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            info = os.fstat(child)
            if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                os.close(child)
                raise ValueError('unsafe source directory')
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _inventory_entry(item):
    metadata, raw = item.split(b'\t', 1)
    mode, kind, blob = metadata.split(b' ')
    name = raw.decode('utf8', errors='strict')
    if kind != b'blob' or mode not in (b'100644', b'100755') or not SHA.fullmatch(blob.decode('ascii')):
        raise ValueError('unsupported source entry')
    if name.startswith('backend/src/'):
        target_stage, relative = 'source', name[len('backend/src/'):]
    elif name in SCHEMA_SCRIPTS or name.startswith('database/migrations/'):
        target_stage, relative = 'schema', name
    else: raise ValueError('unexpected source entry')
    return (target_stage, _components(relative), blob.decode('ascii'), int(mode[-3:], 8), name)


def _inventory(gitrun, target):
    names = ('backend/src', *sorted(SCHEMA_SCRIPTS), 'database/migrations')
    tree = gitrun('ls-tree', '-r', '-z', target, '--', *names)
    if len(tree) > 32 * 1024 * 1024: raise ValueError('source inventory too large')
    entries = []
    for item in tree.split(b'\0'):
        if not item: continue
        entries.append(_inventory_entry(item))
    if (len(entries) > MAX_FILES or not any(item[0] == 'source' for item in entries) or
            not SCHEMA_SCRIPTS.issubset({item[4] for item in entries}) or
            not any(item[4].startswith('database/migrations/') for item in entries)):
        raise ValueError('incomplete source inventory')
    return entries


def _write_entries(entries, stages, gitrun):
    total, budget = 0, [0]
    for target_stage, parts, blob, mode, _ in entries:
        size = int(gitrun('cat-file', '-s', blob))
        total += size
        if size > MAX_FILE or total > MAX_TOTAL: raise ValueError('source too large')
        data = gitrun('cat-file', 'blob', blob)
        if len(data) != size: raise ValueError('source blob mismatch')
        parent = _mkdirs(stages[target_stage], parts[:-1], budget)
        try:
            budget[0] += 1
            if budget[0] > MAX_FILES: raise ValueError('too many source entries')
            fd = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent)
            try:
                remaining = memoryview(data)
                while remaining:
                    written = os.write(fd, remaining)
                    if written <= 0: raise ValueError('source write failed')
                    remaining = remaining[written:]
                os.fchmod(fd, mode); os.fsync(fd)
            finally: os.close(fd)
            os.fsync(parent)
        finally: os.close(parent)


def materialize(root, ident, target, git='/usr/bin/git'):
    """Build two new stages from a checked commit; caller owns/locks fixture."""
    if not IDENT.fullmatch(ident or '') or not SHA.fullmatch(target or ''):
        raise ValueError('invalid source request')
    root = pathlib.Path(root).resolve(strict=True)
    env = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_NO_LAZY_FETCH': '1', 'GIT_OPTIONAL_LOCKS': '0'}
    def gitrun(*args):
        return subprocess.run([git, '-C', str(root), *args], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=30).stdout
    partial = subprocess.run([git, '-C', str(root), 'config', '--get-regexp', r'^(extensions\.partialclone|remote\..*\.promisor|remote\..*\.partialclonefilter)$'], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
    if partial.returncode != 1: raise ValueError('partial or unverified Git repository refused')
    if gitrun('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}').decode('ascii').strip() != target:
        raise ValueError('target is not fetched main')
    entries = _inventory(gitrun, target)
    backend = root / 'backend'
    info = backend.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError('unsafe backend')
    backend_fd = os.open(backend, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    stages = {}
    try:
        for key, prefix in (('source', '.release-stage.'), ('schema', '.release-schema.')):
            name = prefix + ident
            os.mkdir(name, 0o755, dir_fd=backend_fd)
            stages[key] = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=backend_fd)
        _write_entries(entries, stages, gitrun)
        for fd in stages.values(): os.fsync(fd)
        os.fsync(backend_fd)
    finally:
        for fd in stages.values(): os.close(fd)
        os.close(backend_fd)


def _trusted_git():
    entry = pathlib.Path('/usr/bin/git')
    entry_info = entry.lstat()
    if entry_info.st_uid != 0 or entry_info.st_mode & 0o022: raise ValueError('unsafe Git entry')
    resolved = entry.resolve(strict=True)
    info = resolved.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022: raise ValueError('unsafe Git')
    for parent in (entry.parent, *entry.parent.parents, resolved.parent, *resolved.parent.parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022: raise ValueError('unsafe Git ancestor')
    return str(resolved)


def _guard():
    if os.geteuid() != 0 or pathlib.Path(__file__) != LOCK_ROOT / 'production-source-stage.py': raise ValueError('fixed production entry required')
    for directory in (pathlib.Path('/'), pathlib.Path('/root'), LOCK_ROOT):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022: raise ValueError('unsafe ancestor')
    for name in ('production-source-stage.py', 'production-backend-adapter.py', 'production-release-pm2.py', 'maintenance-622-bounded.py'):
        info = (LOCK_ROOT / name).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022: raise ValueError('unsafe program')
    spec = importlib.util.spec_from_file_location('production_backend_adapter', LOCK_ROOT / 'production-backend-adapter.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    module._production_guard(ROOT)
    return _trusted_git()


def main():
    if len(sys.argv) != 3 or not IDENT.fullmatch(sys.argv[1]) or not SHA.fullmatch(sys.argv[2]): raise ValueError('invalid request')
    ident, target = (bytes.fromhex(value).hex() for value in sys.argv[1:])
    git = _guard()
    materialize(ROOT, ident, target, git=git)
    print('verified')

if __name__ == '__main__':
    try: main()
    except Exception:
        print('Source staging failed; retain pending state', file=sys.stderr)
        sys.exit(1)

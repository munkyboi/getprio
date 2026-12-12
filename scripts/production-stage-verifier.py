#!/usr/bin/env python3
"""Verify staged source against Git; this does not authorize a release.

This module deliberately does not make changes or start services. A future
supervisor must establish live source/config identity, runtime-lock continuity,
schema equality and recovery before using its result.
"""
import pathlib
import os
import stat
import re
import subprocess
import importlib.util
import json
import sys

SHA = re.compile(r'^[0-9a-f]{40}$')
NULL_DEVICE = '/dev/null'
SYSTEM_PATH = '/usr/bin:/bin'
SOURCE_MISMATCH = 'staged source does not match commit'
LOCK_NAMES = frozenset(('package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock',
                        'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb', 'bunfig.toml',
                        '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnp.cjs', '.pnp.loader.mjs', '.gitmodules'))
LOADER_PATHS = frozenset(('backend/src/config/env.js', 'backend/src/config/env.ts',
                          'backend/src/server.ts', 'backend/src/app.ts',
                          'backend/tsconfig.json', 'tsconfig.base.json'))


def dependency_control(path):
    """A changed manifest, lock or package-manager config requires another release procedure."""
    name = pathlib.PurePosixPath(path).name
    return name == 'package.json' or name in LOCK_NAMES or '.yarn' in pathlib.PurePosixPath(path).parts


def trusted_git():
    """Resolve the system Git only through root-owned, non-writable paths."""
    source = pathlib.Path('/usr/bin/git')
    info = os.lstat(source)
    if info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError('unsafe system Git entry')
    executable = source.resolve(strict=True)
    info = os.lstat(executable)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError('unsafe system Git executable')
    for parent in (source.parent, *source.parent.parents, executable.parent, *executable.parent.parents):
        info = os.lstat(parent)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe system Git ancestor')
    return str(executable)

def assert_full_repository(git, root, env):
    """Reject configured partial clones before any object lookup."""
    pattern = r'^(extensions\.partialclone|remote\..*\.promisor|remote\..*\.partialclonefilter)$'
    result = subprocess.run([git, '-C', str(root), 'config', '--get-regexp', pattern],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30)
    if result.returncode not in (0, 1) or result.returncode == 0:
        raise ValueError('partial or unverified Git repository refused')

def git_changed_paths(repo, old, new):
    """Read changed tracked paths between two explicit commit objects; no checkout or fetch."""
    if not SHA.fullmatch(old or '') or not SHA.fullmatch(new or ''):
        raise ValueError('full lowercase commit identifiers required')
    root = pathlib.Path(repo).resolve(strict=True)
    env = {'PATH': SYSTEM_PATH, 'HOME': NULL_DEVICE, 'GIT_CONFIG_NOSYSTEM': '1',
           'GIT_CONFIG_GLOBAL': NULL_DEVICE, 'GIT_NO_REPLACE_OBJECTS': '1',
           'GIT_OPTIONAL_LOCKS': '0', 'GIT_NO_LAZY_FETCH': '1', 'LC_ALL': 'C'}
    git = trusted_git()
    assert_full_repository(git, root, env)
    for commit in (old, new):
        kind = subprocess.run(
            [git, '-C', str(root), 'cat-file', '-t', commit],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30,
        ).stdout.strip()
        if kind != b'commit':
            raise ValueError('commit objects required')
        tree = subprocess.run(
            [git, '-C', str(root), 'ls-tree', '-r', '-z', commit],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30,
        ).stdout
        if any(entry.startswith(b'160000 ') for entry in tree.split(b'\0')):
            raise ValueError('gitlinks unsupported in constrained release')
    result = subprocess.run(
        [git, '-C', str(root), 'diff', '--no-ext-diff', '--no-textconv',
         '--name-only', '-z', '--no-renames', old, new, '--'],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=env, timeout=30,
    )
    return [item.decode('utf-8', errors='strict') for item in result.stdout.split(b'\0') if item]


def assert_dependency_manifests_unchanged(repo, old, new):
    paths = git_changed_paths(repo, old, new)
    if any(dependency_control(path) for path in paths):
        raise ValueError('dependency manifests changed; constrained release refused')
    if any(path in LOADER_PATHS for path in paths):
        raise ValueError('startup or environment loader changed; constrained release refused')


def _stage_root(stage):
    supplied_stage = pathlib.Path(stage)
    if not supplied_stage.is_absolute() or supplied_stage != supplied_stage.resolve(strict=True):
        raise ValueError('staged root alias refused')
    stage = supplied_stage
    for directory in (stage, *stage.parents):
        info = os.lstat(directory)
        sticky_system_dir = info.st_uid == 0 and bool(info.st_mode & stat.S_ISVTX)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.geteuid())
                or (info.st_mode & 0o022 and not sticky_system_dir)):
            raise ValueError('unsafe staged ancestor')
    stage_info = os.lstat(stage)
    if stage_info.st_uid != os.geteuid() or stage_info.st_mode & 0o022:
        raise ValueError('unsafe staged owner or mode')
    return stage


def _expected_backend(git, root, env, commit):
    kind = subprocess.run([git, '-C', str(root), 'cat-file', '-t', commit],
                          check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30).stdout.strip()
    if kind != b'commit':
        raise ValueError('commit object required')
    output = subprocess.run([git, '-C', str(root), 'ls-tree', '-r', '-z', commit, '--', 'backend/src'],
                            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30).stdout
    expected = {}
    for entry in output.split(b'\0'):
        if not entry:
            continue
        metadata, name = entry.split(b'\t', 1)
        mode, kind, blob = metadata.split(b' ')
        name = name.decode('utf-8', errors='strict')
        if kind != b'blob' or mode not in (b'100644', b'100755') or not name.startswith('backend/src/'):
            raise ValueError('unsupported Git source entry')
        expected[name[len('backend/src/'):]] = (int(mode[-3:], 8), blob.decode('ascii'))
    if not expected:
        raise ValueError('empty backend source tree')
    return expected


def _verify_file(file, expected_entry, git, root, env):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid() or info.st_size > 64 * 1024 * 1024:
            raise ValueError('unsafe staged source file')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            data = stream.read()
        mode, blob = expected_entry
        if stat.S_IMODE(info.st_mode) != mode or not SHA.fullmatch(blob):
            raise ValueError(SOURCE_MISMATCH)
        size = subprocess.run([git, '-C', str(root), 'cat-file', '-s', blob], check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30).stdout.strip()
        if not size.isdigit() or int(size) != len(data):
            raise ValueError(SOURCE_MISMATCH)
        content = subprocess.run([git, '-C', str(root), 'cat-file', 'blob', blob], check=True,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30).stdout
        if content != data:
            raise ValueError(SOURCE_MISMATCH)
    finally:
        os.close(fd)


def _verify_directory(child, stage, expected_dirs):
    info = os.lstat(child)
    if child.relative_to(stage).as_posix() not in expected_dirs:
        raise ValueError('unexpected staged directory')
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError('unsafe staged directory')


def _verify_stage(stage, expected, git, root, env):
    expected_dirs = {str(parent) for name in expected for parent in pathlib.PurePosixPath(name).parents if str(parent) != '.'}
    actual = set()
    def fail_walk(error):
        raise error
    for directory, dirs, files in os.walk(stage, followlinks=False, onerror=fail_walk):
        for name in dirs:
            _verify_directory(pathlib.Path(directory, name), stage, expected_dirs)
        for name in files:
            file = pathlib.Path(directory, name)
            relative = file.relative_to(stage).as_posix()
            actual.add(relative)
            if relative not in expected:
                raise ValueError('unexpected staged source file')
            _verify_file(file, expected[relative], git, root, env)
    if actual != set(expected):
        raise ValueError('staged source inventory incomplete')


def assert_staged_backend_matches(repo, commit, stage):
    """Compare every staged source byte and mode; caller must freeze writers."""
    if not SHA.fullmatch(commit or ''):
        raise ValueError('full lowercase commit identifier required')
    root = pathlib.Path(repo).resolve(strict=True)
    stage = _stage_root(stage)
    env = {'PATH': SYSTEM_PATH, 'HOME': NULL_DEVICE, 'GIT_CONFIG_NOSYSTEM': '1',
           'GIT_CONFIG_GLOBAL': NULL_DEVICE, 'GIT_NO_REPLACE_OBJECTS': '1',
           'GIT_OPTIONAL_LOCKS': '0', 'GIT_NO_LAZY_FETCH': '1', 'LC_ALL': 'C'}
    git = trusted_git()
    assert_full_repository(git, root, env)
    expected = _expected_backend(git, root, env, commit)
    _verify_stage(stage, expected, git, root, env)


def assert_staged_schema_matches(repo, commit, stage):
    """Verify the entire isolated schema-check script and migrations tree."""
    if not SHA.fullmatch(commit or ''):
        raise ValueError('full lowercase commit identifier required')
    root = pathlib.Path(repo).resolve(strict=True)
    stage = _stage_root(stage)
    env = {'PATH': SYSTEM_PATH, 'HOME': NULL_DEVICE, 'GIT_CONFIG_NOSYSTEM': '1',
           'GIT_CONFIG_GLOBAL': NULL_DEVICE, 'GIT_NO_REPLACE_OBJECTS': '1',
           'GIT_OPTIONAL_LOCKS': '0', 'GIT_NO_LAZY_FETCH': '1', 'LC_ALL': 'C'}
    git = trusted_git()
    assert_full_repository(git, root, env)
    required = {'scripts/production-schema-check.cjs', 'scripts/production-deploy-preflight.cjs'}
    output = subprocess.run([git, '-C', str(root), 'ls-tree', '-r', '-z', commit, '--',
                             *sorted(required), 'database/migrations'], check=True,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30).stdout
    expected = {}
    for entry in output.split(b'\0'):
        if not entry:
            continue
        metadata, raw_name = entry.split(b'\t', 1)
        mode, kind, blob = metadata.split(b' ')
        name = raw_name.decode('utf-8', errors='strict')
        if kind != b'blob' or mode not in (b'100644', b'100755') or not (name in required or name.startswith('database/migrations/')):
            raise ValueError('unsupported schema stage entry')
        expected[name] = (int(mode[-3:], 8), blob.decode('ascii'))
    if not required.issubset(expected) or not any(name.startswith('database/migrations/') for name in expected):
        raise ValueError('schema stage inventory incomplete')
    _verify_stage(stage, expected, git, root, env)

def _request(raw):
    if len(raw) > 1024:
        raise ValueError('invalid request')
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate request key')
            result[key] = value
        return result
    request = json.loads(raw, object_pairs_hook=unique)
    if (not isinstance(request, dict) or set(request) != {'id', 'old', 'new'} or
            not isinstance(request['id'], str) or not re.fullmatch(r'[a-f0-9]{24}', request['id']) or
            not all(isinstance(request[key], str) and SHA.fullmatch(request[key]) for key in ('old', 'new'))):
        raise ValueError('invalid request')
    return {key: bytes.fromhex(request[key]).hex() for key in ('id', 'old', 'new')}


def _locked_production():
    directory = pathlib.Path('/root/getprio-runtime-lock')
    for ancestor in (pathlib.Path('/'), pathlib.Path('/root'), directory):
        info = ancestor.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe production ancestor')
    for filename in ('production-stage-verifier.py', 'production-backend-adapter.py',
                     'production-release-pm2.py', 'maintenance-622-bounded.py'):
        info = (directory / filename).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022:
            raise ValueError('unsafe installed program')
    if pathlib.Path(__file__) != directory / 'production-stage-verifier.py':
        raise ValueError('fixed installed program required')
    spec = importlib.util.spec_from_file_location('production_backend_adapter', directory / 'production-backend-adapter.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module._production_guard(pathlib.Path('/var/www/getprio'))


def main():
    request = _request(sys.stdin.buffer.read(1025))
    _locked_production()
    root = pathlib.Path('/var/www/getprio')
    if sys.argv[1:] == ['--verify-live']:
        assert_staged_backend_matches(root, request['new'], root / 'backend/src')
        print('verified')
        return
    if sys.argv[1:]:
        raise ValueError('invalid mode')
    assert_dependency_manifests_unchanged(root, request['old'], request['new'])
    assert_staged_backend_matches(root, request['old'], root / 'backend/src')
    assert_staged_backend_matches(root, request['new'], root / 'backend' / ('.release-stage.' + request['id']))
    assert_staged_schema_matches(root, request['new'], root / 'backend' / ('.release-schema.' + request['id']))
    print('verified')


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('Source verification unavailable; retain pending state', file=sys.stderr)
        sys.exit(1)

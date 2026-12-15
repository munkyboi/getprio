#!/usr/bin/env python3
"""Two-phase backend transaction under development; not approved for production.

The fixed-path root entry requires a trusted launcher, staged source provenance,
schema check and effective configuration verification before any actual use.
"""
import hashlib
import contextlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import sys

spec = importlib.util.spec_from_file_location('bounded622', pathlib.Path(__file__).with_name('maintenance-622-bounded.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
PRODUCTION_MACHINE_SHA = 'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94'
DOTENV = ('.env', '.env.local', 'backend/.env', 'backend/.env.local')
SOURCE_PATH = 'backend/src'
MANIFEST = 'manifest.json'
UNSAFE_STATE = 'unsafe fixture state'


def _fixture(root, validate):
    if (os.geteuid() == 0 and validate is not _production_guard) or validate is None:
        raise ValueError('nonroot fixture required')
    root = pathlib.Path(root).resolve(strict=True)
    validate(root)
    info = root.lstat()
    forbidden = 0o022 if validate is _production_guard else 0o077
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & forbidden:
        raise ValueError('unsafe fixture root')
    return root


def _production_guard(root):
    """Fixed-path boundary; trusted launcher establishes source/schema preflight."""
    if os.geteuid() != 0 or root != pathlib.Path('/var/www/getprio'):
        raise ValueError('fixed production root required')
    for directory in (pathlib.Path('/'), pathlib.Path('/var'), pathlib.Path('/var/www'), root,
                      root / 'backend', pathlib.Path('/root'), pathlib.Path('/root/getprio-runtime-lock')):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('unsafe production ancestor')
    machine, info = base.read_regular(pathlib.Path('/etc/machine-id'))
    if info.st_uid != 0 or info.st_mode & 0o022 or hashlib.sha256(machine).hexdigest() != PRODUCTION_MACHINE_SHA:
        raise ValueError('production machine identity mismatch')
    if pathlib.Path(__file__) != pathlib.Path('/root/getprio-runtime-lock/production-backend-adapter.py'):
        raise ValueError('fixed installed program required')
    for name in ('production-backend-adapter.py', 'production-release-pm2.py', 'maintenance-622-bounded.py'):
        info = (pathlib.Path('/root/getprio-runtime-lock') / name).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022:
            raise ValueError('unsafe installed program')
    spec = importlib.util.spec_from_file_location('production_release_pm2', '/root/getprio-runtime-lock/production-release-pm2.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    try:
        fd = int(os.environ['GETPRIO_RUNTIME_LOCK_FD'])
    except (KeyError, ValueError):
        raise ValueError('inherited lock required') from None
    module.verify_inherited_lock(fd)
    return module, fd


def _dotenv(root):
    result = []
    for name in DOTENV:
        path = root / name
        if not os.path.lexists(path):
            result.append({'path': name, 'absent': True})
            continue
        data, info = base.read_regular(path)
        if info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise ValueError('unsafe dotenv')
        result.append({'path': name, 'sha256': hashlib.sha256(data).hexdigest(),
                       'mode': stat.S_IMODE(info.st_mode), 'uid': info.st_uid, 'gid': info.st_gid})
    return result


def _backend(root):
    directory = root / 'backend'
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError('unsafe backend directory')
    return directory


@contextlib.contextmanager
def _state_fds(state):
    backend_fd = os.open(state.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    state_fd = None
    try:
        backend_info = os.fstat(backend_fd)
        if backend_info.st_uid != os.geteuid() or backend_info.st_mode & 0o022:
            raise ValueError(UNSAFE_STATE)
        state_fd = os.open(state.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=backend_fd)
        info = os.fstat(state_fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError(UNSAFE_STATE)
        yield backend_fd, state_fd
    finally:
        if state_fd is not None: os.close(state_fd)
        os.close(backend_fd)


def _write_state(state, name, data):
    if name != MANIFEST and not re.fullmatch(r'phase-[a-z-]+', name):
        raise ValueError(UNSAFE_STATE)
    with _state_fds(state) as (_, state_fd):
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=state_fd)
        try:
            with os.fdopen(fd, 'wb', closefd=False) as output:
                output.write(data); output.flush(); os.fsync(fd)
        finally: os.close(fd)
        os.fsync(state_fd)


def _phase(state, name):
    _write_state(state, 'phase-' + name, b'1\n')


def _read_state(state, name):
    if name != MANIFEST and not re.fullmatch(r'phase-[a-z-]+', name):
        raise ValueError(UNSAFE_STATE)
    with _state_fds(state) as (_, state_fd):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=state_fd)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 65536:
                raise ValueError(UNSAFE_STATE)
            with os.fdopen(fd, 'rb', closefd=False) as source:
                return source.read(), info
        finally: os.close(fd)


def _move(state, source, target, *, source_state=False, target_state=False):
    if any(not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9._-]+', name) or name in ('.', '..') for name in (source, target)):
        raise ValueError(UNSAFE_STATE)
    with _state_fds(state) as (backend_fd, state_fd):
        os.rename(source, target, src_dir_fd=state_fd if source_state else backend_fd,
                  dst_dir_fd=state_fd if target_state else backend_fd)
        os.fsync(backend_fd); os.fsync(state_fd)


def _trusted_tree(path):
    def fail_walk(error):
        raise error
    for directory, dirs, files in os.walk(path, followlinks=False, onerror=fail_walk):
        for entry in [pathlib.Path(directory), *(pathlib.Path(directory) / name for name in dirs + files)]:
            info = entry.lstat()
            if (not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) or
                    info.st_uid != os.geteuid() or info.st_mode & 0o022):
                raise ValueError('unsafe source tree')
    info = pathlib.Path(path).lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError('unsafe source tree')


def prepare_fixture(root, candidate, state, runtime, *, target, validate_fixture):
    root = _fixture(root, validate_fixture)
    _backend(root)
    candidate, state = pathlib.Path(candidate), pathlib.Path(state)
    if (candidate.parent != root / 'backend' or state.parent != root / 'backend' or
            candidate.is_symlink() or not candidate.is_dir() or os.path.lexists(state)):
        raise ValueError('unsafe fixture paths')
    source = root / SOURCE_PATH
    _trusted_tree(source)
    _trusted_tree(candidate)
    old_hash, new_hash = base.tree_hash(source), base.tree_hash(candidate)
    if os.stat(source.parent).st_dev != os.stat(candidate.parent).st_dev:
        raise ValueError('cross-device source')
    config = _dotenv(root)
    if not isinstance(target, str) or not re.fullmatch(r'[a-f0-9]{40}', target):
        raise ValueError('target revision required')
    original_revision = runtime.capture_ready_revision()
    baseline = runtime.snapshot_digest()
    if runtime.current_revision() != original_revision:
        raise ValueError('runtime revision changed during preparation')
    if not isinstance(baseline, str) or len(baseline) != 64:
        raise ValueError('runtime snapshot unavailable')
    base.sync_tree(candidate)
    if base.tree_hash(candidate) != new_hash:
        raise ValueError('candidate drift')
    backend_fd = os.open(state.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.mkdir(state.name, mode=0o700, dir_fd=backend_fd)
        os.fsync(backend_fd)
    finally: os.close(backend_fd)
    manifest = json.dumps({'old': old_hash, 'new': new_hash, 'dotenv': config,
                           'originalRevision': original_revision, 'target': target,
                           'runtime': baseline, 'candidate': str(candidate)},
                          sort_keys=True, separators=(',', ':')).encode()
    _write_state(state, MANIFEST, manifest)
    _phase(state, 'prepared')
    return hashlib.sha256(manifest).hexdigest()


def _verify_before(root, source, candidate, manifest, runtime):
    _trusted_tree(source)
    _trusted_tree(candidate)
    if (base.tree_hash(source) != manifest['old'] or base.tree_hash(candidate) != manifest['new'] or
            _dotenv(root) != manifest['dotenv'] or runtime.snapshot_digest() != manifest['runtime'] or
            runtime.current_revision() != manifest['originalRevision']):
        raise ValueError('before-image drift')


def apply_fixture(root, state, anchor, runtime, *, validate_fixture):
    root = _fixture(root, validate_fixture)
    _backend(root)
    state = pathlib.Path(state)
    if state.parent != root / 'backend' or state.is_symlink():
        raise ValueError(UNSAFE_STATE)
    info = state.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError(UNSAFE_STATE)
    data, info = _read_state(state, MANIFEST)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or hashlib.sha256(data).hexdigest() != anchor:
        raise ValueError('manifest anchor mismatch')
    manifest = json.loads(data)
    candidate = pathlib.Path(manifest['candidate'])
    source = root / SOURCE_PATH
    if candidate.parent != root / 'backend' or candidate.is_symlink():
        raise ValueError('candidate identity mismatch')
    _verify_before(root, source, candidate, manifest, runtime)
    _phase(state, 'stop-intent')
    runtime.stop_and_verify()
    _verify_before(root, source, candidate, manifest, runtime)
    _phase(state, 'swap-intent')
    _move(state, 'src', 'old-src', target_state=True)
    _move(state, candidate.name, 'src')
    _phase(state, 'start-intent')
    runtime.start_and_verify(manifest['target'])
    if (_dotenv(root) != manifest['dotenv'] or runtime.snapshot_digest() != manifest['runtime'] or
            runtime.current_revision() != manifest['target']):
        raise RuntimeError('post-restart configuration changed; retain pending state')
    if runtime.ready(manifest['target']):
        _phase(state, 'complete')
        return 'released'
    _phase(state, 'rollback-stop-intent')
    runtime.stop_and_verify()
    _trusted_tree(source)
    _trusted_tree(state / 'old-src')
    if base.tree_hash(source) != manifest['new'] or base.tree_hash(state / 'old-src') != manifest['old'] or _dotenv(root) != manifest['dotenv']:
        raise RuntimeError('rollback state uncertain')
    _phase(state, 'rollback-swap-intent')
    _move(state, 'src', 'failed-src', target_state=True)
    _move(state, 'old-src', 'src', source_state=True)
    runtime.start_and_verify(manifest['originalRevision'])
    if not runtime.ready(manifest['originalRevision']) or runtime.snapshot_digest() != manifest['runtime']:
        raise RuntimeError('restored runtime unverified')
    _phase(state, 'recovered')
    return 'recovered'


def verify_recovered(root, state, anchor, runtime, runtime_module):
    root = _fixture(root, _production_guard)
    _backend(root)
    info = state.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError(UNSAFE_STATE)
    data, info = _read_state(state, MANIFEST)
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600 or hashlib.sha256(data).hexdigest() != anchor:
        raise ValueError('manifest anchor mismatch')
    marker, info = _read_state(state, 'phase-recovered')
    if marker != b'1\n' or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
        raise ValueError('recovery marker unavailable')
    manifest = json.loads(data)
    source = root / SOURCE_PATH
    _trusted_tree(source)
    _, runtime.pid = base.verify_pm2(runtime.pm2, root, runtime_module.EXECUTABLE, runtime_module.ARGUMENTS)
    if (base.tree_hash(source) != manifest['old'] or _dotenv(root) != manifest['dotenv'] or
            runtime.snapshot_digest() != manifest['runtime'] or not runtime.ready(manifest['originalRevision'])):
        raise ValueError('recovered state unverified')
    return 'verified'


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate request key')
        result[key] = value
    return result


def _valid_anchor(operation, anchor):
    if operation == 'prepare':
        return anchor is None
    return isinstance(anchor, str) and bool(re.fullmatch(r'[a-f0-9]{64}', anchor))


def _read_request():
    raw = sys.stdin.buffer.read(2049)
    if len(raw) > 2048:
        raise ValueError('request too large')
    request = json.loads(raw, object_pairs_hook=_unique_pairs)
    if not isinstance(request, dict) or set(request) not in ({'operation', 'state', 'target'}, {'operation', 'state', 'anchor'}):
        raise ValueError('invalid request')
    operation, raw_state = request['operation'], request['state']
    match = re.fullmatch(r'/var/www/getprio/backend/\.release-state\.([a-f0-9]{24})', raw_state) if isinstance(raw_state, str) else None
    if not match or operation not in ('prepare', 'apply', 'verify-recovered'):
        raise ValueError('invalid request')
    # Canonicalize the validated identifier and reconstruct the fixed path;
    # never pass the stdin path itself into filesystem operations.
    ident = bytes.fromhex(match.group(1)).hex()
    anchor = request.get('anchor')
    if not _valid_anchor(operation, anchor):
        raise ValueError('invalid anchor')
    state = pathlib.Path('/var/www/getprio/backend') / ('.release-state.' + ident)
    target = request.get('target')
    if operation == 'prepare':
        if not isinstance(target, str) or not re.fullmatch(r'[a-f0-9]{40}', target): raise ValueError('invalid target')
    elif target is not None: raise ValueError('invalid target')
    return operation, state, ident, anchor, target


def main():
    operation, state, ident, anchor, target = _read_request()
    root = pathlib.Path('/var/www/getprio')
    runtime_module, fd = _production_guard(root)
    runtime = runtime_module.ProductionPM2(fd)
    if operation == 'prepare':
        candidate = root / 'backend' / ('.release-stage.' + ident)
        result = prepare_fixture(root, candidate, state, runtime, target=target, validate_fixture=_production_guard)
    elif operation == 'apply':
        result = apply_fixture(root, state, anchor, runtime, validate_fixture=_production_guard)
    else:
        result = verify_recovered(root, state, anchor, runtime, runtime_module)
    print(result)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('Backend outcome uncertain; retain pending state', file=sys.stderr)
        sys.exit(1)

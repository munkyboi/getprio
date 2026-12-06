#!/usr/bin/env python3
"""Review candidate: recover one interrupted bounded rollout after writer freeze.

Production mode and these exact commands have not been independently reviewed.
Never run against a real host until independent QA and host-specific approval.
The operator must establish PM2 daemon/RPC quiescence before invoking this
command. A stopped status or advisory file lock does not establish quiescence.
"""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import stat
import subprocess
import sys
import time

spec = importlib.util.spec_from_file_location('bounded622', pathlib.Path(__file__).with_name('maintenance-622-bounded.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)


def digest(data): return hashlib.sha256(data).hexdigest()


def load_manifest(maint, expected):
    data, st = base.read_regular(maint / 'manifest.json')
    if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o600 or digest(data) != expected:
        raise RuntimeError('manifest identity or digest mismatch')
    return json.loads(data)


def check_stopped(pm2, root, exe, arguments):
    result = subprocess.run(base.pm2_command(pm2, ['jlist']), env=base.pm2_environment(), capture_output=True, timeout=20, check=True)
    processes = json.loads(result.stdout)
    if len(processes) != 1 or processes[0].get('name') != 'getprio-api': raise RuntimeError('unexpected PM2 apps')
    meta = processes[0].get('pm2_env') or {}
    if pathlib.Path(meta.get('pm_cwd', '')).resolve() != root or meta.get('pm_exec_path') != exe or meta.get('args', []) != arguments:
        raise RuntimeError('PM2 identity mismatch')
    if meta.get('status') != 'stopped': raise RuntimeError('PM2 app must be stopped before recovery')


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument('--app-root', required=True, type=pathlib.Path)
    p.add_argument('--maintenance', required=True, type=pathlib.Path)
    p.add_argument('--manifest-sha256', required=True)
    p.add_argument('--pm2', required=True)
    p.add_argument('--pm2-home', required=True, type=pathlib.Path)
    p.add_argument('--expected-executable', required=True)
    p.add_argument('--expected-args-json', required=True)
    p.add_argument('--health-url', required=True)
    p.add_argument('--expected-old-deployment-sha')
    p.add_argument('--confirm-frozen', required=True, choices=['all-known-writers-frozen'])
    p.add_argument('--confirm-quiescent', required=True, choices=['pm2-daemon-and-rpc-quiescent'])
    p.add_argument('--production', action='store_true')
    p.add_argument('--host-id-sha256')
    return p.parse_args()


def execute(args, *, synthetic_validator=None):
    root = args.app_root.resolve(strict=True)
    maint = args.maintenance.resolve(strict=True)
    home = args.pm2_home.resolve(strict=True)
    expected_args = json.loads(args.expected_args_json)
    if not isinstance(expected_args, list) or not all(isinstance(x, str) for x in expected_args): raise RuntimeError('invalid PM2 arguments')
    _, health_path = base.validate_health_url(args.health_url)
    if args.production and (health_path != '/api/health' or not base.re.fullmatch(r'[a-f0-9]{40}', args.expected_old_deployment_sha or '')): raise RuntimeError('production health identity required')
    if args.production:
        if os.geteuid() != 0 or args.app_root != base.PRODUCTION_ROOT or root != base.PRODUCTION_ROOT or args.pm2_home != base.PRODUCTION_PM2_HOME or home != base.PRODUCTION_PM2_HOME:
            raise RuntimeError('production host paths or owner mismatch')
        machine, _ = base.read_regular(pathlib.Path('/etc/machine-id'))
        if not args.host_id_sha256 or digest(machine) != args.host_id_sha256: raise RuntimeError('machine identity mismatch')
        if args.expected_executable != '/usr/bin/bash' or expected_args != ['-c', 'npm --workspace backend run start']:
            raise RuntimeError('production command mismatch')
        expected_maintenance = base.production_child(args.maintenance, '.maintenance-622-')
        if maint != expected_maintenance or args.pm2 != base.PRODUCTION_PM2 or args.health_url != base.PRODUCTION_HEALTH_URL:
            raise RuntimeError('production process identity mismatch')
        args.pm2 = base.trusted_executable(pathlib.Path(base.PRODUCTION_PM2))
        args.health_url = base.PRODUCTION_HEALTH_URL
    elif os.geteuid() == 0 or synthetic_validator is None:
        raise RuntimeError('synthetic-only root required')
    else:
        synthetic_validator(root)
    st = os.lstat(maint)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
        raise RuntimeError('unsafe maintenance directory')
    if args.maintenance.is_symlink(): raise RuntimeError('maintenance symlink refused')
    lock_path = base.shared_lock_path(root, args.production)
    fd = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW)
    locked = os.fstat(fd); named = os.lstat(lock_path)
    if (locked.st_dev, locked.st_ino) != (named.st_dev, named.st_ino) or locked.st_uid != os.geteuid() or stat.S_IMODE(locked.st_mode) != 0o600 or locked.st_nlink != 1:
        raise RuntimeError('unsafe shared lock')
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    after = os.lstat(lock_path)
    if (locked.st_dev, locked.st_ino) != (after.st_dev, after.st_ino):
        raise RuntimeError('shared lock changed while acquiring')
    os.environ['PM2_HOME'] = str(home)
    check_stopped(args.pm2, root, args.expected_executable, expected_args)
    manifest = load_manifest(maint, args.manifest_sha256)
    if manifest.get('root') != str(root) or manifest.get('pm2_home') != str(home) or manifest.get('old_deployment_sha') != args.expected_old_deployment_sha: raise RuntimeError('manifest target mismatch')
    marker, _ = base.read_regular(maint / 'phase-prepared')
    if marker != b'1\n': raise RuntimeError('missing prepared phase')
    before, backupst = base.read_regular(maint / 'env.before')
    if backupst.st_uid != os.geteuid() or stat.S_IMODE(backupst.st_mode) != 0o600 or digest(before) != manifest.get('env_sha256'):
        raise RuntimeError('dotenv before-image invalid')
    current, currentst = base.read_regular(root / '.env')
    if (stat.S_IMODE(currentst.st_mode), currentst.st_uid, currentst.st_gid) != (manifest.get('env_mode'), manifest.get('env_uid'), manifest.get('env_gid')):
        raise RuntimeError('dotenv metadata drift')
    flagged = before + (b'' if not before or before.endswith(b'\n') else b'\n') + base.FLAG + b'=true\n'
    if current not in (before, flagged): raise RuntimeError('dotenv content drift')
    staged = (root / '.env').with_name('.env.622-next')
    if staged.exists() or staged.is_symlink():
        staged_data, staged_st = base.read_regular(staged)
        if (stat.S_IMODE(staged_st.st_mode), staged_st.st_uid, staged_st.st_gid) != (manifest['env_mode'], manifest['env_uid'], manifest['env_gid']) or staged_data not in (before, flagged):
            raise RuntimeError('unrecognized staged dotenv; manual review required')
        os.unlink(staged)
        base.fsyncdir(staged.parent)
    for item in manifest['dotenv']:
        path = root / item['path']
        if item.get('absent'):
            if path.exists() or path.is_symlink(): raise RuntimeError('unexpected dotenv appeared')
        else:
            data, info = base.read_regular(path)
            if digest(data) != item['sha256'] or (stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid) != (item['mode'], item['uid'], item['gid']): raise RuntimeError('dotenv layer drift')
    dump, _ = base.read_regular(home / 'dump.pm2')
    if digest(dump) != manifest['dump_sha256']: raise RuntimeError('PM2 dump drift; manual review required')
    src = root / 'backend' / 'src'; previous = maint / 'old-src'; failed = maint / 'failed-src'
    old_hash = manifest['old']; candidate_hash = manifest['new']
    current_hash = base.tree_hash(src) if src.exists() else None
    previous_hash = base.tree_hash(previous) if previous.exists() else None
    if current_hash == old_hash:
        if previous_hash is not None: raise RuntimeError('ambiguous duplicate old source')
    elif current_hash in (None, candidate_hash) and previous_hash == old_hash:
        if current_hash == candidate_hash:
            if failed.exists() or failed.is_symlink(): raise RuntimeError('failed source destination exists')
            os.rename(src, failed); base.fsyncdir(src.parent); base.fsyncdir(maint)
        os.rename(previous, src); base.fsyncdir(src.parent); base.fsyncdir(maint)
    else: raise RuntimeError('unrecognized source state')
    if base.tree_hash(src) != old_hash: raise RuntimeError('source restore mismatch')
    if current != before: base.atomic_write(root / '.env', before, currentst)
    if digest(base.read_regular(root / '.env')[0]) != manifest['env_sha256']: raise RuntimeError('dotenv restore mismatch')
    # Retain original marker and before-images until the operator separately
    # validates outcome. A repeat invocation must first stop/quiesce PM2 again.
    if not (maint / 'phase-recovery-restored').exists(): base.phase(maint, 'recovery-restored')
    base.run_pm2(args.pm2, ['restart', 'getprio-api'])
    _, pid = base.verify_pm2(args.pm2, root, args.expected_executable, expected_args)
    for _ in range(50):
        if base.healthy(args.health_url, expected_sha=args.expected_old_deployment_sha): break
        time.sleep(.1)
    else: raise RuntimeError('recovered service unhealthy')
    base.validate_listener(args.health_url, pid)
    print('Recovery health passed. Retain marker and backups for independent verification.')


def run():
    args = parse_args()
    if not args.production or os.geteuid() != 0:
        raise RuntimeError('production-only entry point')
    execute(args)


if __name__ == '__main__':
    try: run()
    except Exception as exc:
        print('STOP: ' + str(exc) + '. Preserve marker and backups; do not retry until PM2 and writers are quiescent.', file=sys.stderr)
        sys.exit(1)

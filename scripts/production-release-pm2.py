#!/usr/bin/env python3
"""Fixed production PM2 adapter; no standalone CLI or release authorization.

The caller must be the trusted runtime-lock child and must establish external
writer/daemon quiescence. FD identity alone cannot prove wrapper lineage.
"""
import importlib.util
import hashlib
import json
import os
import pathlib
import re
import stat
import subprocess
import time

spec = importlib.util.spec_from_file_location('bounded622', pathlib.Path(__file__).with_name('maintenance-622-bounded.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
LOCK = pathlib.Path('/root/getprio-runtime-lock/writer.lock')
PENDING = LOCK.parent / 'operation.pending'
EXECUTABLE = '/usr/bin/bash'
ARGUMENTS = ['-c', 'npm --workspace backend run start']


def verify_inherited_lock(fd):
    if os.geteuid() != 0 or not isinstance(fd, int) or fd < 3:
        raise ValueError('root and inherited lock required')
    opened, named = os.fstat(fd), os.lstat(LOCK)
    if (not stat.S_ISREG(opened.st_mode) or opened.st_uid != 0 or
            stat.S_IMODE(opened.st_mode) != 0o600 or opened.st_nlink != 1 or
            (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino)):
        raise ValueError('inherited lock identity mismatch')
    with open(f'/proc/self/fdinfo/{fd}', encoding='ascii') as file:
        locks = re.findall(r'^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s+0\s+EOF\s*$', file.read(), re.MULTILINE)
    if str(opened.st_ino) not in locks:
        raise ValueError('exclusive inherited flock required')
    pending = os.lstat(PENDING)
    if not stat.S_ISREG(pending.st_mode) or pending.st_uid != 0 or stat.S_IMODE(pending.st_mode) != 0o600 or pending.st_nlink != 1:
        raise ValueError('pending marker required')


class ProductionPM2:
    def __init__(self, lock_fd, *, externally_quiescent=False):
        verify_inherited_lock(lock_fd)
        if os.environ.get('PM2_HOME') != str(base.PRODUCTION_PM2_HOME):
            raise ValueError('fixed production PM2 home required')
        self.fd = lock_fd
        self.pm2 = base.trusted_executable(pathlib.Path(base.PRODUCTION_PM2))
        self.pid = None
        self.stopped = False
        self.externally_quiescent = externally_quiescent

    def _lock(self):
        verify_inherited_lock(self.fd)

    def inherited_environment(self):
        """Read PM2's inherited string environment; this is not live app config."""
        self._lock()
        result = subprocess.run(base.pm2_command(self.pm2, ['jlist']), env=base.pm2_environment(),
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=20, check=True)
        rows = json.loads(result.stdout)
        if not isinstance(rows, list) or len(rows) != 1 or rows[0].get('name') != 'getprio-api':
            raise RuntimeError('unexpected PM2 inventory')
        meta = rows[0].get('pm2_env') or {}
        status, pid = meta.get('status'), rows[0].get('pid')
        if (pathlib.Path(meta.get('pm_cwd', '')).resolve() != base.PRODUCTION_ROOT or
                meta.get('pm_exec_path') != EXECUTABLE or meta.get('args', []) != ARGUMENTS or
                not ((status == 'online' and isinstance(pid, int) and not isinstance(pid, bool) and pid > 0) or
                     (status == 'stopped' and pid == 0))):
            raise RuntimeError('PM2 identity or state mismatch')
        env = meta.get('env')
        if not isinstance(env, dict) or any(not isinstance(k, str) for k in env):
            raise RuntimeError('PM2 environment unavailable')
        return {key: value for key, value in env.items() if isinstance(value, str)}

    def current_revision(self):
        revision = self.inherited_environment().get('DEPLOY_SHA')
        if not isinstance(revision, str) or not re.fullmatch(r'[a-f0-9]{40}', revision):
            raise RuntimeError('existing PM2 revision unavailable')
        return revision

    def capture_ready_revision(self):
        inherited = self.inherited_environment()
        if inherited.get('PM2_HOME') != str(base.PRODUCTION_PM2_HOME) or any(
                key in ('NODE_OPTIONS', 'NODE_PATH') or key.startswith(('LD_', 'DYLD_')) for key in inherited):
            raise RuntimeError('unsafe PM2 environment')
        revision = self.current_revision()
        _, pid = base.verify_pm2(self.pm2, base.PRODUCTION_ROOT, EXECUTABLE, ARGUMENTS)
        base.validate_listener(base.PRODUCTION_HEALTH_URL, pid)
        if not base.healthy(base.PRODUCTION_HEALTH_URL, timeout=2, expected_sha=revision):
            raise RuntimeError('current PM2 revision not verified by health')
        return revision

    def snapshot_digest(self):
        strings = self.inherited_environment()
        strings.pop('DEPLOY_SHA', None)
        encoded = json.dumps(strings, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()
        return hashlib.sha256(encoded).hexdigest()

    def require_stopped_and_quiescent(self):
        """Check stopped state after separate operator verification of RPC quiescence."""
        self._lock()
        if not self.externally_quiescent:
            raise RuntimeError('independent daemon quiescence evidence required')
        result = subprocess.run(base.pm2_command(self.pm2, ['jlist']), env=base.pm2_environment(),
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=20, check=True)
        rows = json.loads(result.stdout)
        if len(rows) != 1 or rows[0].get('name') != 'getprio-api':
            raise RuntimeError('unexpected PM2 inventory')
        meta = rows[0].get('pm2_env') or {}
        if (pathlib.Path(meta.get('pm_cwd', '')).resolve() != base.PRODUCTION_ROOT or
                meta.get('pm_exec_path') != EXECUTABLE or meta.get('args', []) != ARGUMENTS or
                meta.get('status') != 'stopped' or rows[0].get('pid') != 0):
            raise RuntimeError('API stopped state not verified')
        scan = subprocess.run([base.trusted_tool('lsof'), '-nP', '-t', '-iTCP:5000', '-sTCP:LISTEN'],
                              env=base.pm2_environment(), stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10, check=False)
        if scan.returncode != 1 or scan.stdout or scan.stderr.strip():
            raise RuntimeError('API listener absence not verified')

    def stop_and_verify(self):
        self._lock()
        _, pid = base.verify_pm2(self.pm2, base.PRODUCTION_ROOT, EXECUTABLE, ARGUMENTS)
        base.run_pm2(self.pm2, ['stop', 'getprio-api'])
        base.wait_for_stopped(self.pm2, base.PRODUCTION_ROOT, EXECUTABLE, ARGUMENTS,
                              pid, base.PRODUCTION_HEALTH_URL)
        self.stopped = True

    def start_and_verify(self, revision):
        self._lock()
        if not self.stopped or not isinstance(revision, str) or not re.fullmatch(r'[a-f0-9]{40}', revision):
            raise RuntimeError('API was not verified stopped')
        inherited = self.inherited_environment()
        if any(k in ('NODE_OPTIONS', 'NODE_PATH') or k.startswith(('LD_', 'DYLD_')) for k in inherited):
            raise RuntimeError('unsafe PM2 environment')
        inherited['DEPLOY_SHA'] = revision
        inherited['PM2_HOME'] = str(base.PRODUCTION_PM2_HOME)
        # Once the restart RPC is issued the previous stopped proof is stale,
        # including if the RPC times out or the daemon continues asynchronously.
        self.stopped = False
        self.pid = None
        result = subprocess.run(base.pm2_command(self.pm2, ['restart', 'getprio-api', '--update-env']),
                                env=inherited, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=60)
        if result.returncode:
            raise RuntimeError('PM2 command failed; outcome may be uncertain')
        deadline = time.monotonic() + 30
        while True:
            try:
                _, pid = base.verify_pm2(self.pm2, base.PRODUCTION_ROOT, EXECUTABLE, ARGUMENTS)
                base.validate_listener(base.PRODUCTION_HEALTH_URL, pid)
            except RuntimeError as error:
                if str(error) not in ('PM2 API is not online', 'health listener unavailable') or time.monotonic() >= deadline:
                    raise
                time.sleep(.2)
                continue
            self.pid = pid
            self.stopped = False
            return

    def ready(self, revision):
        self._lock()
        if self.stopped or self.pid is None or not isinstance(revision, str) or not re.fullmatch(r'[a-f0-9]{40}', revision):
            raise ValueError('valid running state required')
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            _, pid = base.verify_pm2(self.pm2, base.PRODUCTION_ROOT, EXECUTABLE, ARGUMENTS)
            if pid != self.pid:
                raise RuntimeError('API identity changed')
            base.validate_listener(base.PRODUCTION_HEALTH_URL, pid)
            if self.current_revision() == revision and base.healthy(base.PRODUCTION_HEALTH_URL, timeout=2, expected_sha=revision):
                return True
            time.sleep(.2)
        return False

#!/usr/bin/env python3
"""REVIEW CANDIDATE: bounded source+dotenv swap with an operator writer freeze.

Production mode requires root, the exact reviewed paths and PM2 command, and
an independently established machine-id digest. It has NOT yet had the required
independent review or production preflight: do not run on a real host yet.

Synthetic interruption response (not production instructions):
1. Retain the private maintenance directory and stop all test writers. A timeout
   from a PM2 CLI is an uncertain outcome; ensure its daemon has completed or
   been stopped before touching source, dotenv files or dump metadata.
2. Compare the on-disk names and hashes to manifest.json. An old-src directory
   must hash to the recorded old source; a current src must hash to either the
   recorded old or candidate source. Any other result is a manual hold.
3. Preserve the candidate separately; never delete the only copy. Restore the
   verified old-src as a whole directory on the same filesystem, including when
   the interrupted state has no current src. Sync both parent directories.
4. Compare env.before to its recorded digest and restore its saved uid, gid and
   mode via an exclusive same-directory temporary file, fsync and rename. Check
   other dotenv files and dump against their before-images; do not overwrite a
   drifted file without determining its owner and the cause.
5. Only after verifying source, configuration and a quiescent PM2 daemon,
   restart the original API and verify health, effective settings and stability.
   Keep phase records and before-images until separate review is complete.

These steps intentionally require a human and are not an executable or proven
recovery procedure. Any unrecognized file, uncertain PM2 work or identity
drift must remain stopped for investigation.
"""
import argparse
import fcntl
import hashlib
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import select
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

FLAG = b'LEGACY_SHARED_SECRET_COMPATIBILITY'

PRODUCTION_ROOT = pathlib.Path('/var/www/getprio')
PRODUCTION_PM2_HOME = pathlib.Path('/root/.pm2')
PRODUCTION_PM2 = '/usr/lib/node_modules/pm2/bin/pm2'
PRODUCTION_HEALTH_URL = 'http://127.0.0.1:5000/api/health'


def production_child(value, prefix):
    if prefix not in ('.maintenance-622-', '.candidate-622-'):
        raise RuntimeError('production path identity mismatch')
    path = pathlib.Path(value)
    if path.parent != PRODUCTION_ROOT / 'backend' or not re.fullmatch(re.escape(prefix) + r'[a-f0-9]{8,64}', path.name):
        raise RuntimeError('production path identity mismatch')
    return PRODUCTION_ROOT / 'backend' / path.name



def fsyncdir(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)


def regular(path):
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise RuntimeError('unsafe file')
    return st


def read_regular(path):
    st = regular(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        now = os.fstat(fd)
        if (now.st_dev, now.st_ino) != (st.st_dev, st.st_ino): raise RuntimeError('file changed')
        with os.fdopen(fd, 'rb', closefd=False) as stream: data = stream.read()
    finally: os.close(fd)
    return data, st


def tree_hash(root):
    root = pathlib.Path(root)
    if root.is_symlink() or not root.is_dir(): raise RuntimeError('unsafe source tree')
    digest = hashlib.sha256()
    for p in sorted(root.rglob('*')):
        st = os.lstat(p)
        name = p.relative_to(root).as_posix().encode()
        mode = format(stat.S_IMODE(st.st_mode), '04o').encode()
        if stat.S_ISDIR(st.st_mode):
            digest.update(b'd\0' + name + b'\0' + mode + b'\0')
        elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
            data, _ = read_regular(p)
            digest.update(b'f\0' + name + b'\0' + mode + b'\0' + hashlib.sha256(data).digest())
        else: raise RuntimeError('unsafe source entry')
    return digest.hexdigest()


def sync_tree(root):
    root = pathlib.Path(root)
    paths = sorted(root.rglob('*'), key=lambda p: len(p.parts), reverse=True)
    for path in paths:
        st = os.lstat(path)
        if stat.S_ISDIR(st.st_mode): fsyncdir(path)
        elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            try: os.fsync(fd)
            finally: os.close(fd)
        else: raise RuntimeError('unsafe staged source entry')
    fsyncdir(root)


def validate_root_owned_tree(root):
    for path in [pathlib.Path(root), *pathlib.Path(root).rglob('*')]:
        st = os.lstat(path)
        if st.st_uid != 0 or stat.S_IMODE(st.st_mode) & 0o022:
            raise RuntimeError('unsafe production source ownership or mode')
        if not (stat.S_ISDIR(st.st_mode) or (stat.S_ISREG(st.st_mode) and st.st_nlink == 1)):
            raise RuntimeError('unsafe production source entry')


def write_exclusive(path, data, mode=0o600):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        view = memoryview(data)
        while view:
            n = os.write(fd, view)
            if n <= 0: raise RuntimeError('short write')
            view = view[n:]
        os.fsync(fd)
    finally: os.close(fd)
    fsyncdir(path.parent)


def atomic_write(path, data, st):
    temp = path.with_name(path.name + '.622-next')
    write_exclusive(temp, data, stat.S_IMODE(st.st_mode))
    os.chown(temp, st.st_uid, st.st_gid)
    os.chmod(temp, stat.S_IMODE(st.st_mode))
    fd = os.open(temp, os.O_RDONLY | os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)
    synthetic_kill_after('dotenv-staged')
    os.replace(temp, path)
    fsyncdir(path.parent)


def phase(maintenance, value):
    path = maintenance / ('phase-' + value)
    write_exclusive(path, b'1\n')


def synthetic_kill_after(value):
    # main() requires an unprivileged, private /tmp fixture before reaching here.
    if os.geteuid() != 0 and os.environ.get('GETPRIO_BOUNDED_SYNTHETIC_KILL_AFTER') == value:
        os.kill(os.getpid(), signal.SIGKILL)


def trusted_tool(name):
    """Resolve trusted host tools without inheriting an untrusted root PATH."""
    if name not in ('lsof', 'node', 'curl', 'ps'):
        raise RuntimeError('unsupported system tool')
    if os.geteuid() != 0:
        candidate = shutil.which(name)
        if not candidate: raise RuntimeError('required system tool unavailable')
        return candidate
    return trusted_executable(pathlib.Path('/usr/bin') / name)


def trusted_executable(candidate):
    resolved = candidate.resolve(strict=True)
    for item in (resolved, *resolved.parents):
        info = os.stat(item)
        if info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
            raise RuntimeError('unsafe system tool ownership or permissions')
    if not stat.S_ISREG(os.stat(resolved).st_mode): raise RuntimeError('system tool must be regular')
    return str(resolved)


def pm2_command(binary, args):
    if args not in (['jlist'], ['stop', 'getprio-api'], ['restart', 'getprio-api'],
                    ['restart', 'getprio-api', '--update-env']):
        raise RuntimeError('unsupported PM2 operation')
    if os.geteuid() == 0:
        # Resolve the fixed production executable at the point of use: a
        # caller cannot pass another root-owned executable to this helper.
        verified = trusted_executable(pathlib.Path(PRODUCTION_PM2))
        if binary != verified: raise RuntimeError('production PM2 executable mismatch')
        return [trusted_tool('node'), verified, *args]
    return [binary, *args]


def safe_environment(source):
    env = dict(source)
    if os.geteuid() == 0:
        env['PATH'] = '/usr/bin:/bin'
        for name in list(env):
            if name in ('NODE_OPTIONS', 'NODE_PATH') or name.startswith(('LD_', 'DYLD_')):
                env.pop(name, None)
    return env


def pm2_environment():
    return safe_environment(os.environ)


def run_pm2(binary, args):
    result = subprocess.run(pm2_command(binary, args), env=pm2_environment(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    if result.returncode: raise RuntimeError('PM2 command failed; outcome may be uncertain')


def verify_pm2(binary, expected_cwd, expected_executable, expected_args):
    result = subprocess.run(pm2_command(binary, ['jlist']), env=pm2_environment(), capture_output=True, timeout=20, check=True)
    processes = json.loads(result.stdout)
    if len(processes) != 1 or processes[0].get('name') != 'getprio-api':
        raise RuntimeError('expected exactly one PM2 API process')
    meta = processes[0].get('pm2_env') or {}
    if pathlib.Path(meta.get('pm_cwd', '')).resolve() != expected_cwd:
        raise RuntimeError('PM2 working directory mismatch')
    if meta.get('pm_exec_path') != expected_executable or meta.get('args', []) != expected_args:
        raise RuntimeError('PM2 executable or arguments mismatch')
    if meta.get('status') != 'online':
        raise RuntimeError('PM2 API is not online')
    # Retain PM2's inherited environment only in memory; never print it.
    inherited = meta.get('env') or {}
    if not isinstance(inherited, dict): raise RuntimeError('PM2 environment unavailable')
    pid = processes[0].get('pid')
    if not isinstance(pid, int) or pid <= 0: raise RuntimeError('invalid PM2 process identity')
    return {k: v for k, v in inherited.items() if isinstance(k, str) and isinstance(v, str)}, pid


def wait_for_stopped(binary, root, executable, arguments, old_pid, url, timeout=10):
    lsof = trusted_tool('lsof')
    deadline = time.monotonic() + timeout
    while True:
        result = subprocess.run(pm2_command(binary, ['jlist']), env=pm2_environment(), capture_output=True, timeout=20, check=True)
        processes = json.loads(result.stdout)
        if len(processes) != 1 or processes[0].get('name') != 'getprio-api': raise RuntimeError('PM2 identity changed after stop')
        meta = processes[0].get('pm2_env') or {}
        if pathlib.Path(meta.get('pm_cwd', '')).resolve() != root or meta.get('pm_exec_path') != executable or meta.get('args', []) != arguments:
            raise RuntimeError('PM2 identity changed after stop')
        try:
            os.kill(old_pid, 0)
            exited = False
        except ProcessLookupError:
            exited = True
        except PermissionError:
            raise RuntimeError('cannot verify old process exit') from None
        scan = subprocess.run([lsof, '-nP', '-t', f'-iTCP:{urlsplit(url).port}', '-sTCP:LISTEN'], env=pm2_environment(), capture_output=True, timeout=10)
        if scan.returncode not in (0, 1) or (scan.returncode == 1 and scan.stderr.strip()): raise RuntimeError('cannot verify listener exit')
        listener_absent = scan.returncode == 1 and not scan.stdout.strip()
        if meta.get('status') == 'stopped' and exited and listener_absent: return
        if time.monotonic() >= deadline: raise RuntimeError('PM2 stop not confirmed; preserve before-images and quiesce manually')
        time.sleep(.2)


def validate_effective_config(root, inherited):
    source = root / 'backend' / 'src' / 'config' / 'env.js'
    regular(source)
    # Candidate module resolves the actual dotenv precedence from its real path.
    # The child produces no stdout/stderr so secret material cannot escape.
    code = ("const e=require(process.argv[1]);"
            "const ok=process.env.LEGACY_SHARED_SECRET_COMPATIBILITY==='true'"
            "&&typeof e.jwtSecret==='string'&&e.jwtSecret.length>=32"
            "&&e.csrfSecret===e.jwtSecret&&e.mfaEncryptionSecret===e.jwtSecret"
            "&&e.mfaRecoveryPepper===e.jwtSecret&&e.developerApiKeyPepper===e.jwtSecret;"
            "process.exit(ok?0:1)")
    child_env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), **inherited}
    if os.geteuid() == 0 and any(value and (key in ('NODE_OPTIONS', 'NODE_PATH') or key.startswith(('LD_', 'DYLD_'))) for key, value in inherited.items()):
        raise RuntimeError('unsafe inherited interpreter environment')
    child_env = safe_environment(child_env)
    result = subprocess.run([trusted_tool('node'), '-e', code, str(source)], cwd=root, env=child_env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
    if result.returncode: raise RuntimeError('effective candidate configuration failed')


def validate_health_url(url):
    if os.geteuid() == 0 and url != PRODUCTION_HEALTH_URL:
        raise RuntimeError('production health identity mismatch')
    parsed = urlsplit(url)
    try: port = parsed.port
    except ValueError: raise RuntimeError('invalid health port') from None
    if (parsed.scheme != 'http' or parsed.hostname != '127.0.0.1'
            or parsed.netloc != f'127.0.0.1:{port}' or not port
            or parsed.path not in ('/', '/api/health') or parsed.query or parsed.fragment):
        raise RuntimeError('loopback health endpoint required')
    return int(port), parsed.path


def healthy(url, timeout=5, expected_sha=None):
    port, route = validate_health_url(url)
    deadline = time.monotonic() + timeout
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=timeout) as client:
            client.setblocking(False)
            request = f'GET {route} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'.encode('ascii')
            pending = memoryview(request)
            while pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([], [client], [], remaining)[1]: return False
                sent = client.send(pending)
                if sent <= 0: return False
                pending = pending[sent:]
            response = bytearray()
            while b'\r\n\r\n' not in response:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([client], [], [], remaining)[0]: return False
                chunk = client.recv(4096)
                if not chunk: return False
                response.extend(chunk)
                if len(response) > 16384 and b'\r\n\r\n' not in response: return False
            header, body = bytes(response).split(b'\r\n\r\n', 1)
            if len(header) > 16384: return False
            lines = header.split(b'\r\n')
            if lines[0] not in (b'HTTP/1.0 200 OK', b'HTTP/1.1 200 OK'): return False
            lengths = []
            for line in lines[1:]:
                if b':' not in line: return False
                name, value = line.split(b':', 1)
                if name.strip().lower() == b'transfer-encoding': return False
                if name.strip().lower() == b'content-length': lengths.append(value.strip())
            if len(lengths) > 1 or (lengths and not lengths[0].isdigit()): return False
            if not lengths and route != '/': return False
            size = int(lengths[0]) if lengths else None
            if size is not None and size > 65536: return False
            while size is None or len(body) < size:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([client], [], [], remaining)[0]: return False
                chunk = client.recv(4096)
                if not chunk:
                    if size is not None: return False
                    break
                body += chunk
                if len(body) > 65536 or (size is not None and len(body) > size): return False
            if size is not None and len(body) != size: return False
            if route == '/api/health':
                try: payload = json.loads(body)
                except (UnicodeDecodeError, ValueError): return False
                if not isinstance(payload, dict) or payload.get('status') != 'ok': return False
                if expected_sha is not None and payload.get('deploymentSha') != expected_sha: return False
            return True
    except OSError:
        return False


def validate_listener(url, pm2_pid):
    port = urlsplit(url).port
    lsof = trusted_tool('lsof')
    scan = subprocess.run([lsof, '-nP', '-t', f'-iTCP:{port}', '-sTCP:LISTEN'],
                          env=pm2_environment(), capture_output=True, timeout=10)
    if scan.returncode or not scan.stdout.strip(): raise RuntimeError('health listener unavailable')
    try: listeners = {int(p) for p in scan.stdout.split()}
    except ValueError: raise RuntimeError('invalid listener identity') from None
    for listener in listeners:
        current, seen = listener, set()
        while current != pm2_pid and current > 1 and current not in seen:
            seen.add(current)
            parent = subprocess.run([trusted_tool('ps'), '-o', 'ppid=', '-p', str(current)],
                                    env=pm2_environment(), capture_output=True, timeout=5)
            try: current = int(parent.stdout.strip())
            except ValueError: raise RuntimeError('listener ancestry unavailable') from None
        if current != pm2_pid: raise RuntimeError('health listener is not owned by PM2 API')


def preserve_or_add_legacy_flag(before):
    matches = re.findall(rb'(?m)^[ \t]*(?:export[ \t]+)?' + FLAG + rb'[ \t]*=([^\r\n]*)', before)
    if len(matches) > 1 or (matches and matches[0].strip() != b'true'):
        raise RuntimeError('legacy compatibility flag is ambiguous or not true')
    if matches:
        return before
    return before + (b'' if not before or before.endswith(b'\n') else b'\n') + FLAG + b'=true\n'


def shared_lock_path(root, production):
    return pathlib.Path('/root/.getprio-maintenance-622.lock') if production else root / '.maintenance-622.lock'


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument('--app-root', required=True, type=pathlib.Path)
    parser.add_argument('--candidate-src', required=True, type=pathlib.Path)
    parser.add_argument('--maintenance', required=True, type=pathlib.Path)
    parser.add_argument('--pm2', required=True)
    parser.add_argument('--expected-executable', required=True)
    parser.add_argument('--expected-args-json', required=True)
    parser.add_argument('--production', action='store_true')
    parser.add_argument('--host-id-sha256')
    parser.add_argument('--pm2-home', required=True, type=pathlib.Path)
    parser.add_argument('--health-url', required=True)
    parser.add_argument('--expected-old-deployment-sha')
    parser.add_argument('--expected-candidate-deployment-sha')
    parser.add_argument('--expected-old', required=True)
    parser.add_argument('--expected-candidate', required=True)
    parser.add_argument('--confirm-frozen', choices=['all-known-writers-frozen'], required=True)
    return parser.parse_args()


def execute(args, *, synthetic_validator=None):
    root = args.app_root.resolve(strict=True)
    pm2_home = args.pm2_home.resolve(strict=True)
    if args.production:
        if os.geteuid() != 0 or args.app_root != PRODUCTION_ROOT or root != PRODUCTION_ROOT:
            raise RuntimeError('production root identity mismatch')
        if args.pm2_home != PRODUCTION_PM2_HOME or pm2_home != PRODUCTION_PM2_HOME:
            raise RuntimeError('production PM2 home mismatch')
        machine, _ = read_regular(pathlib.Path('/etc/machine-id'))
        if not args.host_id_sha256 or hashlib.sha256(machine).hexdigest() != args.host_id_sha256:
            raise RuntimeError('production machine identity mismatch')
        if args.expected_executable != '/usr/bin/bash' or json.loads(args.expected_args_json) != ['-c', 'npm --workspace backend run start']:
            raise RuntimeError('production PM2 command mismatch')
        if args.pm2 != PRODUCTION_PM2 or args.health_url != PRODUCTION_HEALTH_URL:
            raise RuntimeError('production process identity mismatch')
        args.pm2 = trusted_executable(pathlib.Path(PRODUCTION_PM2))
        args.health_url = PRODUCTION_HEALTH_URL
        args.maintenance = production_child(args.maintenance, '.maintenance-622-')
        args.candidate_src = production_child(args.candidate_src, '.candidate-622-')
    elif os.geteuid() == 0 or synthetic_validator is None:
        raise RuntimeError('synthetic-only root required')
    else:
        synthetic_validator(root)
    _, health_path = validate_health_url(args.health_url)
    if args.production and (health_path != '/api/health' or not all(re.fullmatch(r'[a-f0-9]{40}', x or '') for x in (args.expected_old_deployment_sha, args.expected_candidate_deployment_sha))): raise RuntimeError('production health identity required')
    lock_path = shared_lock_path(root, args.production)
    lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    lock_meta = os.fstat(lock_fd)
    if not stat.S_ISREG(lock_meta.st_mode) or lock_meta.st_nlink != 1 or lock_meta.st_uid != os.geteuid() or stat.S_IMODE(lock_meta.st_mode) != 0o600:
        raise RuntimeError('unsafe shared lock')
    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    path_meta = os.lstat(lock_path)
    if (lock_meta.st_dev, lock_meta.st_ino) != (path_meta.st_dev, path_meta.st_ino):
        raise RuntimeError('shared lock identity changed')
    candidate = args.candidate_src.resolve(strict=True)
    src = root / 'backend' / 'src'
    env = root / '.env'
    maint = args.maintenance
    if not maint.is_absolute() or maint.exists() or maint.is_symlink(): raise RuntimeError('maintenance path must be new and absolute')
    if args.production:
        if args.candidate_src.is_symlink(): raise RuntimeError('candidate symlink refused')
        for directory in (root, root / 'backend', pm2_home):
            info = os.lstat(directory)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
                raise RuntimeError('unsafe production parent directory')
        validate_root_owned_tree(src)
        validate_root_owned_tree(candidate)
    if src.is_symlink() or candidate == src or src in candidate.parents or candidate in src.parents: raise RuntimeError('unsafe candidate')
    if tree_hash(src) != args.expected_old or tree_hash(candidate) != args.expected_candidate: raise RuntimeError('source identity mismatch')
    sync_tree(candidate)
    if tree_hash(candidate) != args.expected_candidate: raise RuntimeError('candidate drift during staging')
    if os.stat(src.parent).st_dev != os.stat(candidate.parent).st_dev or os.stat(src.parent).st_dev != os.stat(maint.parent).st_dev: raise RuntimeError('paths must share filesystem')
    before, st = read_regular(env)
    if stat.S_IMODE(st.st_mode) != 0o600 or st.st_uid != os.geteuid():
        raise RuntimeError('dotenv owner or mode mismatch')
    after = preserve_or_add_legacy_flag(before)
    if not healthy(args.health_url, expected_sha=args.expected_old_deployment_sha): raise RuntimeError('baseline health failed')
    maint.mkdir(mode=0o700)
    fsyncdir(maint.parent)
    os.environ['PM2_HOME'] = str(pm2_home)
    expected_args = json.loads(args.expected_args_json)
    if not isinstance(expected_args, list) or not all(isinstance(x, str) for x in expected_args):
        raise RuntimeError('invalid PM2 expected arguments')
    inherited, baseline_pid = verify_pm2(args.pm2, root, args.expected_executable, expected_args)
    validate_listener(args.health_url, baseline_pid)
    write_exclusive(maint / 'env.before', before)
    entries = []
    for rel in ('.env.local', 'backend/.env', 'backend/.env.local'):
        p = root / rel
        if p.exists() or p.is_symlink():
            data, info = read_regular(p)
            if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o022:
                raise RuntimeError('unsafe dotenv owner or mode')
            backup = 'dotenv-' + str(len(entries))
            write_exclusive(maint / backup, data)
            entries.append({'path': rel, 'backup': backup, 'sha256': hashlib.sha256(data).hexdigest(), 'mode': stat.S_IMODE(info.st_mode), 'uid': info.st_uid, 'gid': info.st_gid})
        else: entries.append({'path': rel, 'absent': True})
    dump = pm2_home / 'dump.pm2'
    data, info = read_regular(dump)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o022:
        raise RuntimeError('unsafe PM2 dump owner or mode')
    write_exclusive(maint / 'pm2-dump.before', data)
    manifest = {'root': str(root), 'candidate': str(candidate), 'old': args.expected_old, 'new': args.expected_candidate, 'env_sha256': hashlib.sha256(before).hexdigest(), 'env_mode': stat.S_IMODE(st.st_mode), 'env_uid': st.st_uid, 'env_gid': st.st_gid, 'dotenv': entries, 'dump_sha256': hashlib.sha256(data).hexdigest(), 'pm2_home': str(pm2_home), 'old_deployment_sha': args.expected_old_deployment_sha}
    write_exclusive(maint / 'manifest.json', json.dumps(manifest, sort_keys=True).encode())
    phase(maint, 'prepared')
    run_pm2(args.pm2, ['stop', 'getprio-api'])
    wait_for_stopped(args.pm2, root, args.expected_executable, expected_args, baseline_pid, args.health_url)
    phase(maint, 'stopped')
    if tree_hash(src) != args.expected_old or tree_hash(candidate) != args.expected_candidate or read_regular(env)[0] != before: raise RuntimeError('drift before swap')
    old = maint / 'old-src'
    os.rename(src, old); fsyncdir(src.parent); fsyncdir(maint)
    synthetic_kill_after('old-moved')
    phase(maint, 'old-moved')
    os.rename(candidate, src); fsyncdir(src.parent); fsyncdir(candidate.parent)
    synthetic_kill_after('candidate-moved')
    phase(maint, 'candidate-moved')
    if tree_hash(src) != args.expected_candidate: raise RuntimeError('candidate changed during swap')
    if after != before: atomic_write(env, after, st)
    synthetic_kill_after('flag-written')
    phase(maint, 'flag-written')
    validate_effective_config(root, inherited)
    phase(maint, 'config-validated')
    run_pm2(args.pm2, ['restart', 'getprio-api'])
    phase(maint, 'restart-returned')
    _, candidate_pid = verify_pm2(args.pm2, root, args.expected_executable, expected_args)
    for _ in range(50):
        if healthy(args.health_url, expected_sha=args.expected_candidate_deployment_sha): break
        time.sleep(.1)
    else: raise RuntimeError('candidate unhealthy; retain marker and recover manually')
    validate_listener(args.health_url, candidate_pid)
    phase(maint, 'health-ok')
    print('Candidate health passed. Retain maintenance files and complete independent validation before releasing the writer freeze.')


def main():
    args = parse_args()
    if not args.production or os.geteuid() != 0:
        raise RuntimeError('production-only entry point')
    execute(args)


if __name__ == '__main__':
    try: main()
    except Exception as exc:
        print('STOP: ' + str(exc) + '. Preserve all files and the marker. Freeze writers; establish that all PM2 commands and daemon work are quiescent before a human restores the verified old-src and env.before. Do not blindly retry or clear the marker.', file=sys.stderr)
        sys.exit(1)

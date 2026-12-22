#!/usr/bin/env python3
"""Fresh sandbox renewal operator; invoke only as the fixed systemd unit."""
import fcntl
import grp
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import selectors
import stat
import subprocess
import sys
import time

ROOT = pathlib.Path('/var/www/getprio-sandbox')
CONTROL = pathlib.Path('/root/getprio-sandbox-fresh')
CONFIG = CONTROL / 'renew.json'
UNIT = 'getprio-sandbox-renewal.service'
PINNED = {
    'getprio-sandbox-provision-operator.py': 'c28320da4259733d03dc69765ee0e727eaa53937663446a0db6221ff2d7ad869',
    'sandbox-bridge-supervisor.py': '4b08744cbaf2537bcb77b7ba12c50394d6c6d5e2ae25acc3a7f395dcf253dd75',
}


def protected_directory(path):
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for component in filter(None, str(path).split('/')):
            child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = child
            info = os.fstat(fd)
            if info.st_uid != 0 or info.st_mode & 0o022: raise ValueError('unsafe directory')
    finally: os.close(fd)


def private_read(path, maximum):
    before = os.lstat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1 or before.st_size > maximum:
        raise ValueError('unsafe private input')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd); raw = os.read(fd, maximum + 1); after = os.fstat(fd)
        identity = lambda x: (x.st_dev, x.st_ino, x.st_size, x.st_mtime_ns, x.st_ctime_ns)
        if identity(before) != identity(opened) or identity(opened) != identity(after) or len(raw) != opened.st_size:
            raise ValueError('private input changed')
        return raw
    finally: os.close(fd)


def load_pinned(name, digest):
    path = ROOT / 'scripts' / name
    before = os.lstat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_mode & 0o022 or before.st_nlink != 1 or before.st_size > 1048576:
        raise ValueError('unsafe operator source')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd); raw = os.read(fd, 1048577); after = os.fstat(fd)
        identity = lambda x: (x.st_dev, x.st_ino, x.st_size, x.st_mtime_ns, x.st_ctime_ns)
        if identity(before) != identity(opened) or identity(opened) != identity(after) or len(raw) != opened.st_size or hashlib.sha256(raw).hexdigest() != digest:
            raise ValueError('operator source changed')
    finally: os.close(fd)
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader=None))
    module.__file__ = str(path)
    exec(compile(raw, str(path), 'exec'), module.__dict__)
    return module


def show_unit(unit, prop):
    value = subprocess.run(['/usr/bin/systemctl', 'show', unit, '--property=' + prop, '--value'],
                           check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5,
                           env={'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent'}).stdout
    if len(value) > 1024: raise ValueError('invalid unit state')
    return value.decode('ascii').strip()


def bounded_measurement(configuration):
    """Capture bounded output; systemd owns and stops the full cgroup on failure."""
    payload = json.dumps(configuration, separators=(',', ':')).encode()
    if len(payload) > 16384: raise ValueError('measurement input too large')
    child = subprocess.Popen(['/usr/bin/node', str(ROOT / 'scripts/sandbox-fresh-measure.cjs')],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent'})
    output = bytearray(); remaining = memoryview(payload); deadline = time.monotonic() + 40
    selector = selectors.DefaultSelector()
    try:
        os.set_blocking(child.stdin.fileno(), False); os.set_blocking(child.stdout.fileno(), False)
        selector.register(child.stdin, selectors.EVENT_WRITE); selector.register(child.stdout, selectors.EVENT_READ)
        while selector.get_map():
            left = deadline - time.monotonic()
            if left <= 0: raise TimeoutError('measurement timed out')
            for key, _ in selector.select(left):
                if key.fileobj is child.stdin:
                    written = os.write(child.stdin.fileno(), remaining)
                    if written <= 0: raise ValueError('measurement pipe closed')
                    remaining = remaining[written:]
                    if not remaining: selector.unregister(child.stdin); child.stdin.close()
                else:
                    chunk = os.read(child.stdout.fileno(), 4096)
                    if not chunk: selector.unregister(child.stdout); child.stdout.close()
                    else:
                        output.extend(chunk)
                        if len(output) > 16384: raise ValueError('measurement output too large')
        left = deadline - time.monotonic()
        if left <= 0 or child.wait(timeout=left) != 0: raise ValueError('measurement unavailable')
        return json.loads(output)
    finally:
        selector.close()
        if child.stdin and not child.stdin.closed: child.stdin.close()
        if child.stdout and not child.stdout.closed: child.stdout.close()


def service_identity():
    raw = show_unit('getprio-sandbox-db.service', 'MainPID')
    if not re.fullmatch(r'[1-9][0-9]*', raw): raise ValueError('sandbox database unavailable')
    pid = int(raw); proc = pathlib.Path('/proc') / raw
    if os.stat(proc).st_uid != pwd.getpwnam('getprio-sandbox-db').pw_uid:
        raise ValueError('sandbox database uid mismatch')
    if os.path.realpath(proc / 'exe') != '/usr/lib/postgresql/16/bin/postgres': raise ValueError('sandbox database executable mismatch')
    cgroup = (proc / 'cgroup').read_text(encoding='ascii')
    if not any(line.endswith('/getprio-sandbox-db.service') for line in cgroup.splitlines()): raise ValueError('sandbox database cgroup mismatch')
    network = os.stat(proc / 'ns/net'); host_network = os.stat('/proc/1/ns/net')
    if (network.st_dev, network.st_ino) == (host_network.st_dev, host_network.st_ino): raise ValueError('sandbox database network not isolated')
    # /proc stat comm can contain spaces; field 22 is index 19 after the closing parenthesis.
    raw_stat = (proc / 'stat').read_text(encoding='ascii'); fields = raw_stat[raw_stat.rfind(')') + 2:].split()
    start = fields[19]
    if not re.fullmatch(r'[1-9][0-9]*', start): raise ValueError('invalid database start identity')
    return (pid, start, network.st_dev, network.st_ino)


def main():
    if os.geteuid() != 0 or sys.argv[1:] != ['--renew'] or pathlib.Path(os.path.realpath(__file__)) != ROOT / 'scripts/sandbox-fresh-renew-operator.py':
        raise ValueError('invalid operator invocation')
    invocation = os.environ.get('INVOCATION_ID', '')
    if not re.fullmatch(r'[a-f0-9]{32}', invocation) or show_unit(UNIT, 'InvocationID') != invocation:
        raise ValueError('untrusted renewal unit')
    if not any(line.endswith('/' + UNIT) for line in pathlib.Path('/proc/self/cgroup').read_text(encoding='ascii').splitlines()):
        raise ValueError('invalid renewal cgroup')
    # Authenticate the fixed path and the closure using the existing pinned helper.
    for directory in (str(ROOT / 'scripts'), str(CONTROL), '/etc/getprio', '/etc/getprio/sandbox-key-authority'):
        protected_directory(directory)
    raw = private_read(CONFIG, 16384); config = json.loads(raw)
    if (not isinstance(config, dict) or json.dumps(config, separators=(',', ':'), ensure_ascii=False).encode('utf-8') != raw or
            set(config) != {'sourceDigest', 'renewSha256', 'measurement', 'sandboxIdentity'} or
            not all(isinstance(config.get(k), str) and re.fullmatch(r'[a-f0-9]{64}', config[k]) for k in ('sourceDigest', 'renewSha256'))):
        raise ValueError('invalid renewal config')
    renew = load_pinned('sandbox-fresh-renew.py', config['renewSha256'])
    operator = load_pinned('getprio-sandbox-provision-operator.py', PINNED['getprio-sandbox-provision-operator.py'])
    bridge = load_pinned('sandbox-bridge-supervisor.py', PINNED['sandbox-bridge-supervisor.py'])
    if operator.closure_digest() != config['sourceDigest']: raise ValueError('sandbox source mismatch')
    group = grp.getgrnam('getprio-sandbox-control').gr_gid
    lock_path = CONTROL / 'renew.lock'; lock = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW); control_fd = None
    try:
        named = os.lstat(lock_path); opened = os.fstat(lock)
        if not stat.S_ISREG(opened.st_mode) or opened.st_uid != 0 or stat.S_IMODE(opened.st_mode) != 0o600 or opened.st_nlink != 1 or (named.st_dev, named.st_ino) != (opened.st_dev, opened.st_ino):
            raise ValueError('invalid sandbox renewal lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        db = service_identity()
        class Guard:
            @staticmethod
            def verify_lock(fd):
                current = os.fstat(fd); path = os.lstat(lock_path)
                info = pathlib.Path('/proc/self/fdinfo', str(fd)).read_text(encoding='ascii')
                if (current.st_dev, current.st_ino) != (opened.st_dev, opened.st_ino) or (path.st_dev, path.st_ino) != (opened.st_dev, opened.st_ino) or not re.search(r'^lock:\s*\d+:\s*FLOCK\s+ADVISORY\s+WRITE\s+', info, re.MULTILINE):
                    raise ValueError('sandbox renewal lock changed')
                return (opened.st_dev, opened.st_ino)
        guard = Guard(); identity = guard.verify_lock(lock)
        directories = ['/etc/getprio', '/etc/getprio/sandbox-key-authority']
        names = ['sandbox-isolation-baseline.json', 'role.json']
        control_fd = renew.open_owned_directory(str(CONTROL), 0)
        renew.verify_previous_generation(control_fd, directories, names, 0, group)
        pending_identity = renew.begin_pending(control_fd)
        with bridge.provision_bridge(helper=guard, fd=lock, lock_identity=identity, db_pid=db[0]) as bridge_child:
            directory = os.lstat('/run/getprio-sandbox-provision')
            endpoint = os.lstat('/run/getprio-sandbox-provision/.s.PGSQL.55432')
            child_cgroup = pathlib.Path('/proc', str(bridge_child.pid), 'cgroup').read_text(encoding='ascii')
            self_cgroup = pathlib.Path('/proc/self/cgroup').read_text(encoding='ascii')
            child_stat = pathlib.Path('/proc', str(bridge_child.pid), 'stat').read_text(encoding='ascii')
            child_start = child_stat[child_stat.rfind(')') + 2:].split()[19]
            if child_cgroup != self_cgroup or not re.fullmatch(r'[1-9][0-9]*', child_start): raise ValueError('sandbox bridge process mismatch')
            def boundary():
                try:
                    current_dir = os.lstat('/run/getprio-sandbox-provision')
                    current = os.lstat('/run/getprio-sandbox-provision/.s.PGSQL.55432')
                    current_stat = pathlib.Path('/proc', str(bridge_child.pid), 'stat').read_text(encoding='ascii')
                    return (guard.verify_lock(lock) == identity and service_identity() == db and private_read(CONFIG, 16384) == raw and
                            bridge_child.poll() is None and pathlib.Path('/proc', str(bridge_child.pid), 'cgroup').read_text(encoding='ascii') == self_cgroup and
                            current_stat[current_stat.rfind(')') + 2:].split()[19] == child_start and
                            stat.S_ISDIR(current_dir.st_mode) and current_dir.st_uid == 0 and stat.S_IMODE(current_dir.st_mode) == 0o700 and
                            (current_dir.st_dev, current_dir.st_ino) == (directory.st_dev, directory.st_ino) and
                            stat.S_ISSOCK(current.st_mode) and current.st_uid == 0 and stat.S_IMODE(current.st_mode) == 0o700 and
                            (current.st_dev, current.st_ino) == (endpoint.st_dev, endpoint.st_ino))
                except Exception: return False
            def measure():
                if not boundary() or operator.closure_digest() != config['sourceDigest']: raise ValueError('sandbox boundary changed')
                result = bounded_measurement(config['measurement'])
                if not boundary() or operator.closure_digest() != config['sourceDigest']:
                    raise ValueError('sandbox measurement changed')
                return result
            measurement = config['measurement']
            issued, documents = renew.renew_once(measure=measure, verify_boundary=boundary,
                directories=directories, names=names,
                owner=0, group=group, now_ms=lambda: int(time.time() * 1000),
                production_database_fingerprint=measurement['productionDatabaseFingerprint'],
                key_fingerprint=measurement['keyRoleFingerprint'],
                sandbox_identity=config['sandboxIdentity'])
        def final_boundary():
            try:
                return (guard.verify_lock(lock) == identity and service_identity() == db and
                        private_read(CONFIG, 16384) == raw and operator.closure_digest() == config['sourceDigest'])
            except Exception: return False
        renew.complete_pending(control_fd, pending_identity, issued, documents, directories, names, 0, group, final_boundary)
    finally:
        if control_fd is not None: os.close(control_fd)
        os.close(lock)


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Sandbox renewal failed; inspect the isolated service before retrying.', file=sys.stderr)
        sys.exit(1)

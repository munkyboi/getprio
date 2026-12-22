"""Disposable guest: synthetic PGs, actual bridge and fresh renewal components."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import shutil
import subprocess
import sys
from types import SimpleNamespace

source = pathlib.Path(sys.argv[1]).resolve(); root = pathlib.Path(sys.argv[2]).resolve()
unit = sys.argv[3]; sandbox_pid = int(sys.argv[4]); prod_port = int(sys.argv[5]); prod_unit = sys.argv[6]
password = 'synthetic-fixture-password-123456789'; pg = '/usr/lib/postgresql/18/bin/psql'
env = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'PGPASSWORD': password}

def query(port, sql, namespace=None, user='postgres'):
    cmd = [pg, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', str(port), '-U', user, '-d', 'postgres', '-c', sql]
    if namespace: cmd = ['/usr/bin/nsenter', '-t', str(namespace), '-n', *cmd]
    return subprocess.run(cmd, env=env, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30).stdout.decode().strip()

def verify_fixture():
    token = os.environ.get('FRESH_FIXTURE_TOKEN', '')
    if (root.parent != pathlib.Path('/run') or not re.fullmatch(r'getprio-fresh-renew-e2e\.[A-Za-z0-9]{8}', root.name) or
            not re.fullmatch(r'[a-f0-9]{32}', token) or root.is_symlink() or root.stat().st_uid != 0 or root.stat().st_mode & 0o022):
        raise ValueError('invalid fixture root')
    sentinel = root / 'fresh-fixture-sentinel'; info = sentinel.lstat()
    if not sentinel.is_file() or sentinel.is_symlink() or info.st_uid != 0 or info.st_mode & 0o077 or sentinel.read_text() != token:
        raise ValueError('invalid fixture sentinel')
    if not re.fullmatch(r'gps-e2e-[a-f0-9]{12}-sandbox\.service', unit) or prod_unit != unit.replace('-sandbox.service', '-prod.service'):
        raise ValueError('invalid fixture units')
    snapshots = {}
    def service(name):
        out = subprocess.run(['/usr/bin/systemctl', 'show', name, '--property=MainPID', '--value'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=5).stdout.decode().strip()
        if not re.fullmatch(r'[1-9][0-9]*', out): raise ValueError('fixture service unavailable')
        pid = int(out); proc = pathlib.Path('/proc') / out
        if os.stat(proc).st_uid != pwd.getpwnam('postgres').pw_uid or os.path.realpath(proc / 'exe') != '/usr/lib/postgresql/18/bin/postgres': raise ValueError('invalid fixture process')
        if not any(line.endswith('/' + name) for line in (proc / 'cgroup').read_text().splitlines()): raise ValueError('invalid fixture cgroup')
        invocation = subprocess.run(['/usr/bin/systemctl', 'show', name, '--property=InvocationID', '--value'], stdout=subprocess.PIPE, check=True, timeout=5).stdout.decode().strip()
        stat = (proc / 'stat').read_text().rsplit(')', 1)[1].split()
        if not re.fullmatch(r'[a-f0-9]{32}', invocation) or len(stat) < 20: raise ValueError('invalid service identity')
        snapshot = (pid, stat[19], invocation)
        if name in snapshots and snapshots[name] != snapshot: raise ValueError('fixture service changed')
        snapshots[name] = snapshot
        return pid
    prod_pid = service(prod_unit)
    if service(unit) != sandbox_pid or prod_pid == sandbox_pid: raise ValueError('fixture process mismatch')
    sand_net = os.stat(f'/proc/{sandbox_pid}/ns/net'); prod_net = os.stat(f'/proc/{prod_pid}/ns/net'); host_net = os.stat('/proc/1/ns/net')
    if ((sand_net.st_dev, sand_net.st_ino) == (prod_net.st_dev, prod_net.st_ino) or
            (prod_net.st_dev, prod_net.st_ino) != (host_net.st_dev, host_net.st_ino)):
        raise ValueError('fixture network namespaces overlap')
    clusters = []
    for name, port, namespace in (('prod', prod_port, None), ('sandbox', 55432, sandbox_pid)):
        data = root / name; info = data.lstat()
        if data.is_symlink() or not data.is_dir() or info.st_uid != pwd.getpwnam('postgres').pw_uid or info.st_mode & 0o077:
            raise ValueError('invalid fixture data')
        sql = "SELECT current_setting('data_directory')||'|'||current_setting('port')||'|'||current_user||'|'||(pg_control_system()).system_identifier::text"
        values = query(port, sql, namespace).split('|')
        if len(values) != 4 or values[:3] != [str(data), str(port), 'postgres'] or not re.fullmatch(r'[1-9][0-9]*', values[3]):
            raise ValueError('fixture database identity mismatch')
        control = subprocess.run(['/usr/sbin/runuser', '-u', 'postgres', '--', '/usr/lib/postgresql/18/bin/pg_controldata', str(data)],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10).stdout.decode()
        matches = re.findall(r'^Database system identifier:\s*([1-9][0-9]*)\s*$', control, re.MULTILINE)
        if matches != [values[3]]: raise ValueError('fixture cluster identity mismatch')
        clusters.append(values[3])
    if clusters[0] == clusters[1]: raise ValueError('fixture clusters overlap')
    if service(prod_unit) != prod_pid or service(unit) != sandbox_pid: raise ValueError('fixture service changed')
    return prod_pid

prod_pid = verify_fixture()

query(prod_port, f"CREATE ROLE fresh_measure LOGIN PASSWORD '{password}'; CREATE ROLE fresh_key LOGIN PASSWORD '{password}'; GRANT EXECUTE ON FUNCTION pg_control_system() TO fresh_measure, fresh_key")
query(55432, f"CREATE ROLE fresh_runtime LOGIN PASSWORD '{password}'; REVOKE CREATE ON DATABASE postgres FROM PUBLIC; GRANT CONNECT ON DATABASE postgres TO fresh_runtime; GRANT EXECUTE ON FUNCTION pg_control_system() TO fresh_runtime", sandbox_pid)
identity_sql = "SELECT (pg_control_system()).system_identifier::text||'|'||d.oid::text||'|'||r.oid::text FROM pg_database d,pg_roles r WHERE d.datname=current_database() AND r.rolname=current_user"
prod = query(prod_port, identity_sql, user='fresh_measure').split('|')
key = query(prod_port, identity_sql, user='fresh_key').split('|')
sand = query(55432, identity_sql, sandbox_pid, user='fresh_runtime').split('|')
if len(prod) != 3 or len(key) != 3 or len(sand) != 3 or prod[0] == sand[0]: raise ValueError('fixture identities overlap')
fp = lambda cluster, oid: hashlib.sha256(f'{cluster}:{oid}'.encode()).hexdigest()
checkout = root / 'checkout'; shutil.copytree(source, checkout)
bridge_dir = root / 'bridge'; socket_path = bridge_dir / '.s.PGSQL.55432'
for relative in ('scripts/sandbox-provision-client.cjs', 'scripts/sandbox-db-provision-bridge.cjs'):
    file = checkout / relative
    text = file.read_text()
    if text.count("'/run/getprio-sandbox-provision'") != 1: raise ValueError('unexpected fixture socket substitution')
    text = text.replace("'/run/getprio-sandbox-provision'", repr(str(bridge_dir)))
    if relative.endswith('sandbox-db-provision-bridge.cjs'):
        if text.count('getprio-sandbox-db.service') != 1: raise ValueError('unexpected fixture unit substitution')
        text = text.replace('getprio-sandbox-db.service', unit)
    file.write_text(text)

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module

supervisor = load('fresh_fixture_bridge', checkout / 'scripts/sandbox-bridge-supervisor.py')
supervisor.DIRECTORY = bridge_dir; supervisor.SOCKET = socket_path
supervisor.BRIDGE = str(checkout / 'scripts/sandbox-db-provision-bridge.cjs')
renew = load('fresh_fixture_renew', checkout / 'scripts/sandbox-fresh-renew.py')
control = root / 'renew-control'; control.mkdir(mode=0o700)
lock_file = control / 'lock'; lock_file.write_bytes(b''); lock_file.chmod(0o600)
lock = os.open(lock_file, os.O_RDWR); fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
lock_stat = os.fstat(lock); lock_identity = (lock_stat.st_dev, lock_stat.st_ino)
def verify_lock(fd):
    info = os.fstat(fd); named = lock_file.stat()
    if (info.st_dev, info.st_ino) != lock_identity or (named.st_dev, named.st_ino) != lock_identity: raise ValueError('lock changed')
    return lock_identity
helper = SimpleNamespace(verify_lock=verify_lock)
base_dir = root / 'baseline'; key_dir = root / 'key'; base_dir.mkdir(mode=0o700); key_dir.mkdir(mode=0o700)
directories = [str(base_dir), str(key_dir)]; names = ['base.json', 'key.json']
measurement = {'productionUrl': f'postgres://fresh_measure:{password}@127.0.0.1:{prod_port}/postgres',
               'sandboxUrl': f'postgres://fresh_runtime:{password}@127.0.0.1:55432/postgres',
               'keyUrl': f'postgres://fresh_key:{password}@127.0.0.1:{prod_port}/postgres',
               'productionDatabaseFingerprint': fp(prod[0], prod[1]), 'productionRoleFingerprint': fp(prod[0], prod[2]),
               'keyRoleFingerprint': fp(key[0], key[2]), 'release': 'a' * 40}
control_fd = renew.open_owned_directory(str(control), 0)
try:
    if renew.verify_previous_generation(control_fd, directories, names, 0, 0) is not None: raise ValueError('fixture not fresh')
    pending = renew.begin_pending(control_fd)
    with supervisor.provision_bridge(helper=helper, fd=lock, lock_identity=lock_identity, db_pid=sandbox_pid) as child:
        endpoint = socket_path.lstat()
        def boundary():
            try:
                current = socket_path.lstat()
                return verify_lock(lock) == lock_identity and child.poll() is None and (current.st_dev, current.st_ino) == (endpoint.st_dev, endpoint.st_ino)
            except Exception: return False
        def measure():
            proc = subprocess.run(['/usr/bin/node', str(checkout / 'scripts/sandbox-fresh-measure.cjs')],
                input=json.dumps(measurement).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=40, check=True,
                env={'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent'})
            return json.loads(proc.stdout)
        issued, documents = renew.renew_once(measure=measure, verify_boundary=boundary, directories=directories, names=names,
            owner=0, group=0, now_ms=lambda: __import__('time').time_ns() // 1000000,
            production_database_fingerprint=fp(prod[0], prod[1]), key_fingerprint=fp(key[0], key[2]),
            sandbox_identity={'clusterId': sand[0], 'databaseId': sand[1], 'roleId': sand[2]})
    renew.complete_pending(control_fd, pending, issued, documents, directories, names, 0, 0, lambda: verify_lock(lock) == lock_identity)
    if renew.verify_previous_generation(control_fd, directories, names, 0, 0) != issued or bridge_dir.exists():
        raise ValueError('fixture renewal verification failed')
finally:
    os.close(control_fd); os.close(lock)
print('PASS: synthetic real bridge and PG measurements renewed coherent fresh baselines')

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
sys.dont_write_bytecode = True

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
# The remaining fixture is assembled below from authenticated guest-local paths.
bridge_dir = root / 'bridge'; control = root / 'control'; etc = root / 'etc'; key_dir = etc / 'sandbox-key-authority'
for directory in (control, etc, key_dir): directory.mkdir(mode=0o700)
(control / 'renew.lock').write_bytes(b''); (control / 'renew.lock').chmod(0o600)
main_unit = unit.replace('-sandbox.service', '-renew.service')

def replace_file(relative, changes):
    file = checkout / relative; text = file.read_text()
    for old, new, expected in changes:
        if text.count(old) != expected: raise ValueError('fixture source substitution count: ' + relative)
        text = text.replace(old, new)
    file.write_text(text)

replace_file('scripts/sandbox-provision-client.cjs', [('/run/getprio-sandbox-provision', str(bridge_dir), 1)])
replace_file('scripts/sandbox-db-provision-bridge.cjs', [('/run/getprio-sandbox-provision', str(bridge_dir), 1), ('getprio-sandbox-db.service', unit, 1)])
replace_file('scripts/sandbox-bridge-supervisor.py', [('/run/getprio-sandbox-provision', str(bridge_dir), 1), ('/var/www/getprio-sandbox', str(checkout), 1)])
replace_file('scripts/getprio-sandbox-provision-operator.py', [('/var/www/getprio-sandbox', str(checkout), 1)])
operator_path = checkout / 'scripts/sandbox-fresh-renew-operator.py'
changes = [('/var/www/getprio-sandbox', str(checkout), 1), ('/root/getprio-sandbox-fresh', str(control), 1),
           ('/etc/getprio/sandbox-key-authority', str(key_dir), 2), ('/etc/getprio', str(etc), 2),
           ('/run/getprio-sandbox-provision', str(bridge_dir), 4), ('getprio-sandbox-renewal.service', main_unit, 1),
           ('getprio-sandbox-db.service', unit, 2), ('getprio-sandbox-db', 'postgres', 1),
           ('getprio-sandbox-control', 'root', 1), ('/usr/lib/postgresql/16/bin/postgres', '/usr/lib/postgresql/18/bin/postgres', 1)]
replace_file('scripts/sandbox-fresh-renew-operator.py', changes)
# Fixture-only evidence that this invocation reached the real pending check.
gate = root / 'pending-gate-invocation'
old_gate = '        renew.verify_previous_generation(control_fd, directories, names, 0, group)'
new_gate = f"        pathlib.Path({str(gate)!r}).write_text(os.environ['INVOCATION_ID'])\n" + old_gate
replace_file('scripts/sandbox-fresh-renew-operator.py', [(old_gate, new_gate, 1)])
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
helper = checkout / 'scripts/getprio-sandbox-provision-operator.py'; bridge = checkout / 'scripts/sandbox-bridge-supervisor.py'
replace_file('scripts/sandbox-fresh-renew-operator.py', [
    ('c28320da4259733d03dc69765ee0e727eaa53937663446a0db6221ff2d7ad869', sha(helper), 1),
    ('4b08744cbaf2537bcb77b7ba12c50394d6c6d5e2ae25acc3a7f395dcf253dd75', sha(bridge), 1)])
# Source closure is calculated using the real reviewed helper after every guest-local rewrite.
spec = importlib.util.spec_from_file_location('synthetic_provision_operator', helper)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
measurement = {'productionUrl': f'postgres://fresh_measure:{password}@127.0.0.1:{prod_port}/postgres',
               'sandboxUrl': f'postgres://fresh_runtime:{password}@127.0.0.1:55432/postgres',
               'keyUrl': f'postgres://fresh_key:{password}@127.0.0.1:{prod_port}/postgres',
               'productionDatabaseFingerprint': fp(prod[0], prod[1]), 'productionRoleFingerprint': fp(prod[0], prod[2]),
               'keyRoleFingerprint': fp(key[0], key[2]), 'release': 'a' * 40}
config = {'sourceDigest': module.closure_digest(), 'renewSha256': sha(checkout / 'scripts/sandbox-fresh-renew.py'),
          'measurement': measurement, 'sandboxIdentity': {'clusterId': sand[0], 'databaseId': sand[1], 'roleId': sand[2]}}
config_path = control / 'renew.json'; config_path.write_text(json.dumps(config, separators=(',', ':'))); config_path.chmod(0o600)
timer_unit = main_unit.removesuffix('.service') + '.timer'
for name in (main_unit, timer_unit):
    if subprocess.run(['/usr/bin/systemctl', 'show', name, '-p', 'LoadState', '--value'], check=True, stdout=subprocess.PIPE).stdout.strip() == b'loaded':
        raise ValueError('fixture unit already exists')
subprocess.run(['/usr/bin/systemd-run', '--quiet', '--on-active=1s', '--on-unit-inactive=3s',
                '--timer-property=AccuracySec=1s', '--unit', main_unit.removesuffix('.service'),
                '--property=Type=oneshot', '--property=User=root', '--property=Group=root', '--property=UMask=0077',
                '--property=PrivateTmp=yes', '--property=NoNewPrivileges=yes', '--property=TimeoutStartSec=120',
                '--property=KillMode=control-group', '/usr/bin/python3', '-I', str(operator_path), '--renew'],
               check=True, timeout=15)
def show(name, prop):
    return subprocess.run(['/usr/bin/systemctl', 'show', name, '-p', prop, '--value'],
                          check=True, stdout=subprocess.PIPE, timeout=5).stdout.decode().strip()
invocation = show(timer_unit, 'InvocationID')
if not re.fullmatch(r'[a-f0-9]{32}', invocation): raise ValueError('UNCERTAIN: timer identity unavailable')
identity_file = root / 'timer-unit-id'; identity_file.write_text(invocation); identity_file.chmod(0o600)
spec = importlib.util.spec_from_file_location('synthetic_renew_receipt', checkout / 'scripts/sandbox-fresh-renew.py')
renew = importlib.util.module_from_spec(spec); spec.loader.exec_module(renew)
control_fd = renew.open_owned_directory(str(control), 0)
import time
try:
    seen = set(); deadline = time.monotonic() + 40
    while len(seen) < 2:
        if show(timer_unit, 'InvocationID') != invocation or time.monotonic() >= deadline:
            raise ValueError('UNCERTAIN: timer did not renew twice')
        try:
            generation = renew.verify_previous_generation(control_fd, [str(etc), str(key_dir)],
                         ['sandbox-isolation-baseline.json', 'role.json'], 0, 0)
            if generation is not None: seen.add(generation)
        except (ValueError, FileNotFoundError): pass
        time.sleep(.1)
    if show(timer_unit, 'InvocationID') != invocation: raise ValueError('timer identity changed')
    # Run the real baseline readers against fixture files, with only their fixed
    # /etc path redirected and the clock advanced to the generated expiry.
    check_expiry = r"""const fs=require('node:fs'), path=require('node:path');
const root=process.argv[1], etc=process.argv[2], release='a'.repeat(40);
for (const name of ['lstatSync','openSync']) { const original=fs[name]; fs[name]=function(p,...args) {
  if (typeof p==='string' && (p==='/etc/getprio' || p.startsWith('/etc/getprio/'))) p=etc+p.slice('/etc/getprio'.length);
  return original.call(this,p,...args); }; }
const base=require(path.join(root,'backend/src/services/sandboxBaseline')).loadSandboxBaseline;
const key=require(path.join(root,'backend/src/services/sandboxKeyAuthorityBaseline')).loadSandboxKeyBaseline;
const current=base(release); key(release); Date.now=()=>current.expiresAt;
for (const load of [base,key]) { let refused=false; try { load(release); } catch { refused=true; } if (!refused) process.exit(1); }
"""
    subprocess.run(['/usr/bin/node', '-e', check_expiry, str(checkout), str(etc)],
                   check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    # Simulate an unresolved prior publication while holding the real fixture lock.
    lock = os.open(control / 'renew.lock', os.O_RDWR | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if show(main_unit, 'MainPID') != '0': raise ValueError('renewal active before failure injection')
        before_invocation = show(main_unit, 'InvocationID')
        paths = [control / 'renew-complete.json', etc / 'sandbox-isolation-baseline.json', key_dir / 'role.json']
        prior = [path.read_bytes() for path in paths]
        marker = renew.begin_pending(control_fd)
        marker_bytes = (control / 'renew.pending').read_bytes()
    finally: os.close(lock)
    deadline = time.monotonic() + 20
    while True:
        current_invocation = show(main_unit, 'InvocationID')
        if (re.fullmatch(r'[a-f0-9]{32}', current_invocation) and current_invocation != before_invocation and
                show(main_unit, 'Result') == 'exit-code' and show(main_unit, 'MainPID') == '0' and
                gate.is_file() and gate.read_text() == current_invocation): break
        if show(timer_unit, 'InvocationID') != invocation or time.monotonic() >= deadline:
            raise ValueError('UNCERTAIN: pending renewal was not refused')
        time.sleep(.1)
    failed_id = root / 'failed-unit-id'; failed_id.write_text(current_invocation); failed_id.chmod(0o600)
    info = os.stat('renew.pending', dir_fd=control_fd, follow_symlinks=False)
    if ((info.st_dev, info.st_ino) != marker or (control / 'renew.pending').read_bytes() != marker_bytes or
            [path.read_bytes() for path in paths] != prior or bridge_dir.exists()):
        raise ValueError('failed renewal changed committed state')
finally: os.close(control_fd)
print('PASS: timer renewed twice, readers refused expiry, and pending renewal preserved state')

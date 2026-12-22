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
_common_spec = importlib.util.spec_from_file_location('renew_fixture_common', pathlib.Path(__file__).with_name('sandbox-fresh-renew-fixture-common.py'))
_common = importlib.util.module_from_spec(_common_spec); _common_spec.loader.exec_module(_common)
source, root, unit, sandbox_pid, prod_port, prod_unit, password, prod, key, sand, fp = _common.setup(sys.argv)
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

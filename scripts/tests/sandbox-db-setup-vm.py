"""Disposable VM only; invoked by the private-NSS accounts VM shell fixture."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import shutil
import stat
import sys
from types import SimpleNamespace

accounts_path = pathlib.Path(sys.argv[1]).resolve()
work = pathlib.Path(sys.argv[2]).resolve()
inputs = accounts_path.parent
def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, inputs / filename)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result

accounts = load('sandbox_accounts_fixture', accounts_path.name)
cluster = load('sandbox_cluster_fixture', 'cluster.py')
bootstrap = load('sandbox_bootstrap_fixture', 'bootstrap.py')
checkout = work / 'checkout'
(checkout / 'scripts').mkdir(parents=True)
base = work / 'base'
base.mkdir(mode=0o711)
private = work / 'private'
private.mkdir(mode=0o700)
lock = private / 'writer.lock'
lock.touch(mode=0o600)
marker = private / 'operation.pending'
marker.write_bytes(b'pending')
marker.chmod(0o600)
complete = private / 'installation.complete'
complete.write_bytes(b'getprio-runtime-lock-v1\n')
complete.chmod(0o600)
pg = pathlib.Path('/usr/lib/postgresql/18/bin')
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
digest = 'b' * 64
common = {'release': 'a' * 40, 'sourceDigest': digest}
account_manifest = {**common, 'groupaddSha256': sha(accounts.GROUPADD), 'useraddSha256': sha(accounts.USERADD), 'nologinSha256': sha(accounts.NOLOGIN)}
cluster_manifest = {**common, 'initdbSha256': sha(pg/'initdb'), 'controldataSha256': sha(pg/'pg_controldata'),
                    'setprivSha256': sha(pathlib.Path('/usr/bin/setpriv')), 'dashSha256': sha(pathlib.Path('/usr/bin/dash')),
                    'catSha256': sha(pathlib.Path('/usr/bin/cat')), 'adminPassword': 'synthetic-fixture-password-123456789'}
for name, value in [('accounts.json', account_manifest), ('cluster-init.json', cluster_manifest)]:
    p = private / name
    p.write_text(json.dumps(value))
    p.chmod(0o600)

def protected(path, directory, private=False):
    value = os.lstat(path)
    if value.st_uid != 0 or (not stat.S_ISDIR(value.st_mode) if directory else not stat.S_ISREG(value.st_mode)):
        raise ValueError('unsafe fixture')
    if private and value.st_mode & 0o077: raise ValueError('unsafe fixture')
    return value
def read(path, maximum, private=False):
    protected(path, False, private)
    data = pathlib.Path(path).read_bytes()
    if len(data) > maximum: raise ValueError('oversized fixture')
    return data
def verify(fd):
    opened, named, pending = os.fstat(fd), os.lstat(lock), os.lstat(marker)
    if (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino): raise ValueError('lock changed')
    if not re.search(r'^lock:\s*\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+', pathlib.Path(f'/proc/self/fdinfo/{fd}').read_text(), re.M):
        raise ValueError('no lock')
    return opened.st_dev, opened.st_ino, pending.st_dev, pending.st_ino
def publish(path, value):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try: os.write(fd, json.dumps(value).encode()); os.fsync(fd)
    finally: os.close(fd)
helper = SimpleNamespace(LOCK=lock, MACHINE_SHA256=sha(pathlib.Path('/etc/machine-id')),
    ancestors=lambda _: None, protected=protected, read_protected=read, verify_lock=verify,
    file_sha256=lambda p, _: sha(p), closure_digest=lambda: digest, publish_receipt=publish)
accounts.ROOT = checkout; accounts.MANIFEST = private/'accounts.json'; accounts.__file__ = str(checkout/'scripts/getprio-sandbox-accounts.py')
accounts.bootstrap_guard = lambda: helper
cluster.ROOT = checkout; cluster.BASE = base; cluster.DATA = base/'postgres'; cluster.MANIFEST = private/'cluster-init.json'
cluster.INITDB = pg/'initdb'; cluster.CONTROLDATA = pg/'pg_controldata'; cluster.__file__ = str(checkout/'scripts/getprio-sandbox-cluster-init.py')
cluster.bootstrap_guard = lambda: helper
bootstrap.ROOT = checkout; bootstrap.CONTROL = private; bootstrap.__file__ = str(checkout/'scripts/getprio-sandbox-bootstrap.py')
bootstrap.load_operator = lambda name, expected_hash=None: helper if name == 'getprio-sandbox-provision-operator.py' else accounts if name == 'getprio-sandbox-accounts.py' else cluster
fd = os.open(lock, os.O_RDWR)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.environ['GETPRIO_RUNTIME_LOCK_FD'] = str(fd)
    sys.argv = ['fixture', '--writers-independently-frozen']
    if bootstrap.main() != 75 or not marker.exists() or (base/'postgres'/'postmaster.pid').exists(): raise AssertionError('bootstrap failed')
    print('PASS: synthetic account and cluster bootstrap under one real lock; no server started.')
    dbsetup = load('sandbox_db_setup_fixture', 'db-setup.py')
    source_unit = pathlib.Path(os.environ['SYNTHETIC_DB_UNIT']).resolve()
    source_target = checkout/'deploy/systemd/getprio-sandbox-db.service'
    source_target.parent.mkdir(parents=True)
    shutil.copyfile(source_unit, source_target)
    units = work/'units'; units.mkdir(mode=0o755)
    dbsetup.ROOT = checkout; dbsetup.PRIVATE = private; dbsetup.DATA = base/'postgres'
    dbsetup.UNIT = units/'getprio-sandbox-db.service'; dbsetup.CONTROLDATA = pg/'pg_controldata'
    dbsetup.run(fd, bootstrap, helper)
    if sha(dbsetup.UNIT) != dbsetup.UNIT_SHA or not marker.exists() or (dbsetup.DATA/'postmaster.pid').exists():
        raise AssertionError('database setup mismatch')
    try: dbsetup.run(fd, bootstrap, helper)
    except ValueError: pass
    else: raise AssertionError('database unit overwritten')
    print('PASS: dedicated synthetic cluster unit staged without starting; retry refused.')
finally: os.close(fd)

#!/usr/bin/env python3
"""Disposable VM only: real lock and initdb with synthetic fixed boundaries."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import sys
import tempfile
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import patch

source = pathlib.Path(sys.argv[1]).resolve()
pg_bin = pathlib.Path(sys.argv[2]).resolve()
if os.geteuid() != 0 or not source.is_file() or str(pg_bin) != '/usr/lib/postgresql/18/bin': raise SystemExit(2)
spec = importlib.util.spec_from_file_location('sandbox_cluster_init_fixture', source)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
root = pathlib.Path(tempfile.mkdtemp(prefix='getprio-cluster-operator-vm-', dir='/tmp')).resolve()
root.chmod(0o711)
checkout = root/'checkout'; (checkout/'scripts').mkdir(parents=True)
own_script = checkout/'scripts/getprio-sandbox-cluster-init.py'; own_script.write_bytes(source.read_bytes())
base = root/'base'; base.mkdir(mode=0o711)
private = root/'private'; private.mkdir(mode=0o700)
control = root/'control'; control.mkdir(mode=0o700)
lock = control/'writer.lock'; lock.write_bytes(b''); lock.chmod(0o600)
marker = control/'operation.pending'; marker.write_bytes(b'pending'); marker.chmod(0o600)
complete = control/'installation.complete'; complete.write_bytes(b'getprio-runtime-lock-v1\n'); complete.chmod(0o600)
manifest = private/'cluster-init.json'; receipt_path = private/'cluster-init-receipt.json'
source_digest = 'a'*64; password = 'synthetic-password-not-production-123'
initdb = pg_bin/'initdb'; controldata = pg_bin/'pg_controldata'; setpriv = pathlib.Path('/usr/bin/setpriv')
dash = pathlib.Path('/usr/bin/dash'); cat = pathlib.Path('/usr/bin/cat')
sha = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
manifest.write_text(json.dumps({'sourceDigest':source_digest,'release':'b'*40,'initdbSha256':sha(initdb),
    'controldataSha256':sha(controldata),'setprivSha256':sha(setpriv),'dashSha256':sha(dash),
    'catSha256':sha(cat),'adminPassword':password})); manifest.chmod(0o600)

def protected(path, directory, private=False):
    value = os.lstat(path)
    if value.st_uid != 0 or (not stat.S_ISDIR(value.st_mode) if directory else not stat.S_ISREG(value.st_mode)):
        raise ValueError('unsafe fixture')
    if private and value.st_mode & 0o077: raise ValueError('unsafe fixture')
    return value

def read_protected(path, maximum, private=False):
    protected(path, False, private)
    raw = pathlib.Path(path).read_bytes()
    if len(raw) > maximum: raise ValueError('oversized fixture')
    return raw

def verify_lock(fd):
    opened = os.fstat(fd); named = os.lstat(lock); pending = os.lstat(marker)
    if (opened.st_dev,opened.st_ino) != (named.st_dev,named.st_ino): raise ValueError('lock changed')
    info = pathlib.Path(f'/proc/self/fdinfo/{fd}').read_text()
    if not re.search(r'^lock:\s*\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+', info, re.MULTILINE): raise ValueError('no lock')
    return opened.st_dev,opened.st_ino,pending.st_dev,pending.st_ino

def publish_receipt(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try: os.write(fd,json.dumps(data).encode()); os.fsync(fd)
    finally: os.close(fd)

helper = SimpleNamespace(LOCK=lock, MACHINE_SHA256=sha(pathlib.Path('/etc/machine-id')),
    ancestors=lambda _:None, protected=protected, read_protected=read_protected, verify_lock=verify_lock,
    file_sha256=lambda path, maximum:sha(path), closure_digest=lambda:source_digest, publish_receipt=publish_receipt)
fd = os.open(lock,os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX | fcntl.LOCK_NB)
try:
    with ExitStack() as stack:
        for key, value in {'ROOT':checkout,'BASE':base,'DATA':base/'postgres','MANIFEST':manifest,'INITDB':initdb,
            'CONTROLDATA':controldata,'SETPRIV':setpriv,'DASH':dash,'CAT':cat,'ACCOUNT':'postgres','__file__':str(own_script)}.items():
            stack.enter_context(patch.object(module,key,value))
        stack.enter_context(patch.object(module,'bootstrap_guard',return_value=helper))
        stack.enter_context(patch.object(module.sys,'argv',['fixture','--writers-independently-frozen']))
        stack.enter_context(patch.dict(os.environ,{'GETPRIO_RUNTIME_LOCK_FD':str(fd)}))
        if module.main() != 75: raise AssertionError('expected pending status')
        receipt = json.loads(receipt_path.read_text())
        if len(receipt['clusterFingerprint']) != 64 or password in receipt_path.read_text() or not marker.exists(): raise AssertionError('invalid receipt')
        try: module.main(); raise AssertionError('existing cluster accepted')
        except ValueError: pass
    if (base/'postgres'/'postmaster.pid').exists(): raise AssertionError('unexpected running server')
    print('PASS: synthetic real-lock initializer created a new cluster and retained its marker.')
    print('Retained synthetic fixture:',root)
finally:
    os.close(fd)

"""Exercise the account operator against private synthetic NSS in a disposable VM.

Host-specific guards are substituted; account management and NSS are real.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import sys
from types import SimpleNamespace

source = pathlib.Path(sys.argv[1]).resolve()
work = pathlib.Path(sys.argv[2]).resolve()
spec = importlib.util.spec_from_file_location('accounts_operator', source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
checkout = work / 'checkout'
(checkout / 'scripts').mkdir(parents=True)
private = work / 'private'
private.mkdir()
lock = private / 'writer.lock'
lock.touch(mode=0o600)
manifest = private / 'accounts.json'
binary_hashes = {key: hashlib.sha256(path.read_bytes()).hexdigest() for path, key in
                 ((module.GROUPADD, 'groupaddSha256'), (module.USERADD, 'useraddSha256'),
                  (module.NOLOGIN, 'nologinSha256'))}
manifest.write_text(json.dumps({'sourceDigest': 'a' * 64, 'release': 'b' * 40, **binary_hashes}))
receipt = []
def read(path, limit, private=False):
    if path.name == 'installation.complete': return b'getprio-runtime-lock-v1\n'
    return path.read_bytes()
def verify_lock(fd):
    if os.fstat(fd).st_ino != lock.stat().st_ino: raise ValueError('fixture lock mismatch')
    return (1, 2, 3, 4)
helper = SimpleNamespace(LOCK=lock, MACHINE_SHA256=hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest(),
                         ancestors=lambda _: None, protected=lambda *args, **kwargs: None,
                         verify_lock=verify_lock, read_protected=read,
                         file_sha256=lambda path, _: hashlib.sha256(path.read_bytes()).hexdigest(),
                         closure_digest=lambda: 'a' * 64,
                         publish_receipt=lambda path, value: receipt.append(value))
module.ROOT = checkout
module.MANIFEST = manifest
module.__file__ = str(checkout / 'scripts/getprio-sandbox-accounts.py')
module.bootstrap_guard = lambda: helper
fd = os.open(lock, os.O_RDONLY)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.environ['GETPRIO_RUNTIME_LOCK_FD'] = str(fd)
    sys.argv = ['fixture', '--writers-independently-frozen']
    assert module.main() == 75 and len(receipt) == 1
finally:
    os.close(fd)

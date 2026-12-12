"""Disposable VM fixture: actual nsenter, flock and owned child cleanup."""
import fcntl
import importlib.util
import os
import pathlib
import re
import socket
import sys
from types import SimpleNamespace

source = pathlib.Path(sys.argv[1]).resolve(); root = pathlib.Path(sys.argv[2]).resolve(); pid = int(sys.argv[3])
spec = importlib.util.spec_from_file_location('sandbox_supervisor_fixture', source)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
directory = root / 'socket'; endpoint = directory / '.s.PGSQL.55432'
node = root / 'server.cjs'
node.write_text('const net=require("node:net");process.umask(0o077);net.createServer(s=>s.end("fixture")).listen(' + repr(str(endpoint)) + ');')
lock = root / 'lock'; lock.touch(mode=0o600)
marker = root / 'marker'; marker.write_bytes(b'pending'); marker.chmod(0o600)
fd = os.open(lock, os.O_RDWR)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
def verify(handle):
    opened, named, pending = os.fstat(handle), lock.stat(), marker.stat()
    if (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino): raise ValueError('lock changed')
    if not re.search(r'^lock:\s*\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+', pathlib.Path(f'/proc/self/fdinfo/{handle}').read_text(), re.M):
        raise ValueError('lock not held')
    return opened.st_dev, opened.st_ino, pending.st_dev, pending.st_ino
module.DIRECTORY = directory; module.SOCKET = endpoint; module.BRIDGE = str(node)
helper = SimpleNamespace(verify_lock=verify)
try:
    with module.provision_bridge(helper=helper, fd=fd, lock_identity=verify(fd), db_pid=pid):
        client = socket.socket(socket.AF_UNIX); client.settimeout(3); client.connect(str(endpoint))
        if client.recv(100) != b'fixture': raise AssertionError('wrong fixture response')
        client.close()
    if directory.exists() or not marker.exists(): raise AssertionError('cleanup failed')
    print('PASS: real lock and private-namespace bridge child cleaned; marker retained.')
finally: os.close(fd)

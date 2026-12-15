"""Disposable isolated VM only: synthetic cgroup-v2 descendant containment."""
import importlib.util
import os
import pathlib
import sys
import tempfile

if os.geteuid() != 0 or sys.platform != 'linux':
    raise SystemExit('Requires root in disposable Linux VM')
root = pathlib.Path(sys.argv[1]).resolve(strict=True)

def load(name):
    spec = importlib.util.spec_from_file_location(name, root / 'scripts' / (name + '.py'))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result

cgroup = load('sandbox-reference-cgroup')
ipc = load('sandbox-reference-ipc')
supervisor = load('sandbox-reference-supervisor')
fixture = pathlib.Path(tempfile.mkdtemp(prefix='getprio-reference-cgroup.', dir='/var/tmp'))
pidfile = fixture / 'descendant'
child = r'''import json, os, socket, sys, time
s = socket.socket(fileno=int(sys.argv[-1]))
n = int.from_bytes(s.recv(4), 'big')
payload = b''
while len(payload) < n: payload += s.recv(n-len(payload))
request = json.loads(payload)
pid = os.fork()
if pid == 0:
    os.setsid()
    s.close()
    with open(sys.argv[1], 'w') as out: out.write(str(os.getpid()))
    while True: time.sleep(1)
while not os.path.exists(sys.argv[1]): time.sleep(.01)
reply = json.dumps({'operationId':request['operationId'],'result':{'ok':True}}).encode()
s.sendall(len(reply).to_bytes(4,'big') + reply)
s.close()
'''
fd = os.open('/sys/fs/cgroup', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    info = os.fstat(fd)
    identity = info.st_dev, info.st_ino
    before = set(os.listdir(fd))
    def verify_parent(handle):
        current = os.fstat(handle)
        return (current.st_dev, current.st_ino) == identity and current.st_uid == 0
    argv = (sys.executable, str(root / 'scripts/sandbox-reference-cgroup-child.py'),
            sys.executable, '-c', child, str(pidfile))
    result = supervisor.run_reference(cgroup=cgroup, ipc=ipc, parent_fd=fd,
                                      verify_parent=verify_parent, verify_boundary=lambda: True,
                                      argv=argv, operation_id='a'*64, request={}, timeout=10)
    if result != {'ok': True} or not pidfile.exists() or set(os.listdir(fd)) != before:
        raise ValueError('Synthetic cgroup cleanup verification failed')
    print('PASS: synthetic setsid descendant contained and cgroup removed; fixture retained:', fixture)
finally:
    os.close(fd)

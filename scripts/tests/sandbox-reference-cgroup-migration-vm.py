"""Disposable VM only: synthetic cgroup migration denied after UID drop."""
import importlib.util
import os
import pathlib
import pwd
import sys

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
account = pwd.getpwnam('nobody')
child = r'''import json, os, socket, sys
s = socket.socket(fileno=int(sys.argv[-1]))
n = int.from_bytes(s.recv(4), 'big'); payload = b''
while len(payload) < n: payload += s.recv(n-len(payload))
request = json.loads(payload)
os.setgroups([]); os.setgid(int(sys.argv[2])); os.setuid(int(sys.argv[1]))
with open('/proc/self/status') as source: status = source.read()
caps = [line for line in status.splitlines() if line.startswith(('CapEff:', 'CapPrm:', 'CapAmb:'))]
if len(caps) != 3 or any(int(line.split()[1],16) for line in caps): raise ValueError('capabilities retained')
try:
    with open('/sys/fs/cgroup/cgroup.procs','w') as target: target.write('0')
except PermissionError: pass
else: raise ValueError('migration unexpectedly permitted')
reply = json.dumps({'operationId':request['operationId'],'result':{'denied':True}}).encode()
s.sendall(len(reply).to_bytes(4,'big') + reply); s.close()
'''
fd = os.open('/sys/fs/cgroup', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    info = os.fstat(fd); identity = info.st_dev, info.st_ino
    before = set(os.listdir(fd))
    def verify_parent(handle):
        current = os.fstat(handle)
        return (current.st_dev, current.st_ino) == identity and current.st_uid == 0
    argv = (sys.executable, str(root / 'scripts/sandbox-reference-cgroup-child.py'),
            sys.executable, '-c', child, str(account.pw_uid), str(account.pw_gid))
    result = supervisor.run_reference(cgroup=cgroup, ipc=ipc, parent_fd=fd,
                                      verify_parent=verify_parent, verify_boundary=lambda: True,
                                      argv=argv, operation_id='a'*64, request={}, timeout=10)
    if result != {'denied': True} or set(os.listdir(fd)) != before:
        raise ValueError('Synthetic migration test failed')
    print('PASS: synthetic unprivileged process could not migrate; cgroup removed')
finally:
    os.close(fd)

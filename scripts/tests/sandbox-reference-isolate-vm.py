"""Disposable Linux VM only: synthetic namespace/chroot and FD probe."""
import importlib.util
import json
import os
import pathlib
import pwd
import shutil
import stat
import sys
import tempfile

if os.geteuid() != 0 or sys.platform != 'linux':
    raise SystemExit('Requires root in disposable Linux VM')
source = pathlib.Path(sys.argv[1]).resolve(strict=True)
def load(name):
    spec = importlib.util.spec_from_file_location(name, source / 'scripts' / (name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module
cgroup = load('sandbox-reference-cgroup')
ipc = load('sandbox-reference-ipc')
supervisor = load('sandbox-reference-supervisor')
fixture = pathlib.Path(tempfile.mkdtemp(prefix='getprio-reference-isolate.', dir='/var/tmp'))
root_name = 'a' * 64
root = fixture / root_name; root.mkdir(mode=0o755)
for path in ('bin', 'lib/aarch64-linux-gnu', 'proc', 'dev'):
    (root / path).mkdir(parents=True, exist_ok=True)
for src, dst in (('/bin/busybox', 'bin/busybox'), ('/lib/ld-linux-aarch64.so.1', 'lib/ld-linux-aarch64.so.1'),
                 ('/usr/lib/aarch64-linux-gnu/libc.so.6', 'lib/aarch64-linux-gnu/libc.so.6'),
                 ('/usr/lib/aarch64-linux-gnu/libresolv.so.2', 'lib/aarch64-linux-gnu/libresolv.so.2')):
    origin = pathlib.Path(src).resolve(strict=True)
    info = origin.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError('Synthetic binary provenance invalid')
    shutil.copyfile(origin, root / dst)
    os.chmod(root / dst, 0o555)
os.mknod(root / 'dev/null', stat.S_IFCHR | 0o666, os.makedev(1, 3))
os.chmod(root / 'dev/null', 0o666)
sentinel = fixture / 'host-only'; sentinel.write_text('synthetic')
injected = os.open(sentinel, os.O_RDONLY | os.O_NOFOLLOW)
root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
root_parent_fd = os.open(fixture, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
parent_fd = os.open('/sys/fs/cgroup', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
account = pwd.getpwnam('nobody')
try:
    initial = os.fstat(parent_fd); parent_identity = (initial.st_dev, initial.st_ino)
    before = set(os.listdir(parent_fd))
    ns = {name: os.readlink('/proc/self/ns/' + name) for name in ('pid', 'mnt', 'net', 'ipc', 'uts')}
    operation = 'a' * 64
    request = json.dumps({'operationId':operation,'request':{}}, separators=(',', ':')).encode()
    response = json.dumps({'operationId':operation,'result':{'ok':True}}, separators=(',', ':')).encode()
    frame = len(response).to_bytes(4, 'big') + response
    escaped = ''.join('\\%03o' % byte for byte in frame)
    checks = [f"test \"$(/bin/busybox readlink /proc/self/ns/{name})\" != '{value}'" for name,value in ns.items()]
    for key in ('CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'):
        checks.append(f"/bin/busybox grep -Eq '^{key}:[[:space:]]*0+$' /proc/self/status")
    checks.extend([f"test \"$(/bin/busybox id -u)\" = '{account.pw_uid}'",
                   f"test \"$(/bin/busybox id -g)\" = '{account.pw_gid}'",
                   "/bin/busybox grep -Eq '^Groups:[[:space:]]*$' /proc/self/status",
                   "/bin/busybox grep -Eq '^NoNewPrivs:[[:space:]]*1$' /proc/self/status",
                   "/bin/busybox grep -Eq '^NSpid:[[:space:]]*1$' /proc/1/status",
                   "test \"$(/bin/busybox pwd)\" = /", f"test ! -e /proc/self/fd/{injected}",
                   f"test ! -e '{sentinel}'", 'test ! -e /sys/fs/cgroup',
                   "/bin/busybox grep -q 'lo:' /proc/net/dev",
                   "! /bin/busybox grep -Eq 'eth[0-9]+:' /proc/net/dev",
                   "test \"$(/bin/busybox wc -l < /proc/net/route)\" = 1"])
    script = '#!/bin/busybox sh\nset -eu\n' + '\n'.join(checks) + '\n'
    script += f'eval "exec 3<&$1"\n/bin/busybox dd bs=1 count={len(request)+4} of=/dev/null <&3 2>/dev/null\n'
    script += f"/bin/busybox printf '%b' '{escaped}' >&3\n"
    (root / 'probe').write_text(script); os.chmod(root / 'probe', 0o555)
    (root / 'bin/reference').write_text('#!/bin/busybox sh\nexec /bin/busybox sh /probe "$2"\n')
    os.chmod(root / 'bin/reference', 0o555)
    isolate_source = (source / 'scripts/sandbox-reference-isolate.py').read_text()
    child_source = (source / 'scripts/sandbox-reference-cgroup-child.py').read_text()
    substitutions = [("ROOT_PARENT = '/var/lib/getprio-reference/roots'", f'ROOT_PARENT = {str(fixture)!r}'),
                     ("NODE = '/usr/bin/node'", "NODE = '/bin/reference'")]
    for original, replacement in substitutions:
        if isolate_source.count(original) != 1: raise ValueError('Unexpected synthetic isolate source')
        isolate_source = isolate_source.replace(original, replacement)
    isolate_path = fixture / 'synthetic-isolate.py'
    isolate_path.write_text(isolate_source); os.chmod(isolate_path, 0o500)
    for original, replacement in [("ROOT_PARENT = '/var/lib/getprio-reference/roots'", f'ROOT_PARENT = {str(fixture)!r}'),
                                  ("ISOLATE = '/var/www/getprio-sandbox/scripts/sandbox-reference-isolate.py'", f'ISOLATE = {str(isolate_path)!r}')]:
        if child_source.count(original) != 1: raise ValueError('Unexpected synthetic child source')
        child_source = child_source.replace(original, replacement)
    child_path = fixture / 'synthetic-child.py'
    child_path.write_text(child_source); os.chmod(child_path, 0o500)
    def verify_parent(fd):
        current = os.fstat(fd)
        return (current.st_dev, current.st_ino) == parent_identity and current.st_uid == 0
    argv = (sys.executable, '-I', str(child_path), str(root_fd), str(root_parent_fd),
            str(account.pw_uid), str(account.pw_gid), str(fixture), root_name)
    result = supervisor.run_reference(cgroup=cgroup, ipc=ipc, parent_fd=parent_fd,
                                      verify_parent=verify_parent, verify_boundary=lambda: True,
                                      argv=argv, operation_id=operation, request={}, extra_fds=(root_fd, root_parent_fd, injected), timeout=15)
    if result != {'ok':True} or set(os.listdir(parent_fd)) != before:
        raise ValueError('Synthetic isolation verification failed')
    print('PASS: synthetic namespace, UID/capability, FD, path and network probe; fixture retained:', fixture)
finally:
    os.close(parent_fd); os.close(root_fd); os.close(root_parent_fd); os.close(injected)

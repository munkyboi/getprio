#!/usr/bin/env python3
"""Deliver the pinned production staging receiver and program archive.

The checked SSH host key authenticates transport. The remote receiver validates
host identity before any staging. The user must independently freeze writers and
trust this caller/interpreter; failures may leave a stage for review. Staging and installation are separate explicit actions; neither restarts a service.
"""
import ast
import base64
import hashlib
import io
import ipaddress
import os
import pathlib
import shlex
import stat
import subprocess
import sys
import tarfile
import tempfile

HOST = '167.71.210.149'
FINGERPRINT = 'SHA256:+KJhms/JRby5FCWLE6E51OR03rSaHA9NcOB4lIydQPE'
RECEIVER_SHA256 = '7d78751ee282f2f8d052b3654e557349a5faf6454f3c7a77633ba4b66ed4d818'
SOURCE_BOOTSTRAP_SHA256 = '702c4e88a9526186c79f36043063b9fea2324e7b6029e19d50e5c7a3e55db9ca'
BASELINE_RECOVERY_SHA256 = '8a3653f9a3e9b0933ee2cbb39c7c36a1533e1adbabb8f18d294b7b1e0bd658a5'
BASELINE_BOOTSTRAP_SHA256 = '579bf496e46e002c6671971eddd900b11c0e38e23e61f7b2f722d257388b7192'
BASELINE_INITIALIZER_SHA256 = '1feaf5bfa4abb544c9082f32a437a031795b1cdf7d029b14452e40d84fb468da'
SOURCE_BUNDLE_SHA256 = '3a9385e3bcb30ae3f86c6f55ed6ab8eb2ce54c56b1e354a0cbbbcf9cc40239bb'
KEY = pathlib.Path.home() / '.ssh/getprio_do_deploy'
MAX_FILE = 4 * 1024 * 1024
CLEAN_ENV = {'PATH': '/usr/bin:/bin', 'HOME': str(pathlib.Path.home()), 'LANG': 'C'}


def read_file(path, owner, *, private=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1 or info.st_mode & 0o022 or (private and stat.S_IMODE(info.st_mode) != 0o600) or info.st_size > MAX_FILE:
            raise ValueError('unsafe delivery input')
        with os.fdopen(os.dup(fd), 'rb') as stream: data = stream.read(MAX_FILE + 1)
        if len(data) != info.st_size: raise ValueError('delivery input changed')
        return data
    finally:
        os.close(fd)


def prepare(directory, owner):
    receiver = read_file(directory / 'production-host-stage.py', owner)
    if hashlib.sha256(receiver).hexdigest() != RECEIVER_SHA256: raise ValueError('receiver mismatch')
    tree = ast.parse(receiver)
    assignments = [node for node in tree.body if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) and node.targets[0].id == 'MANIFEST']
    if len(assignments) != 1: raise ValueError('invalid receiver manifest')
    manifest = ast.literal_eval(assignments[0].value)
    if not isinstance(manifest, dict) or len(manifest) != 20: raise ValueError('invalid receiver manifest')
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode='w', format=tarfile.USTAR_FORMAT) as archive:
        for name, digest in sorted(manifest.items()):
            if not isinstance(name, str) or pathlib.PurePath(name).name != name or not isinstance(digest, str) or len(digest) != 64:
                raise ValueError('invalid receiver manifest')
            data = read_file(directory / name, owner)
            if hashlib.sha256(data).hexdigest() != digest: raise ValueError('program mismatch')
            item = tarfile.TarInfo(name); item.size = len(data); item.mode = 0o600; item.mtime = 0
            archive.addfile(item, io.BytesIO(data))
    if payload.tell() > 32 * 1024 * 1024: raise ValueError('archive too large')
    return receiver, payload.getvalue()


def transport(remote, payload, key, expected, runner=subprocess.run, timeout=120):
    read_file(key, os.getuid(), private=True)
    if str(ipaddress.ip_address(HOST)) != HOST: raise ValueError('invalid host')
    scan = runner(['/usr/bin/ssh-keyscan', '-T', '5', '-t', 'ed25519', HOST], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8, check=True, env=CLEAN_ENV).stdout
    fingerprints = runner(['/usr/bin/ssh-keygen', '-lf', '-'], input=scan, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True, env=CLEAN_ENV).stdout.decode('ascii').splitlines()
    if len(fingerprints) != 1 or len(fingerprints[0].split()) < 2 or fingerprints[0].split()[1] != FINGERPRINT:
        raise ValueError('SSH host key mismatch')
    fd, name = tempfile.mkstemp(prefix='getprio-known-host-')
    try:
        os.fchmod(fd, 0o600)
        view = memoryview(scan)
        while view:
            count = os.write(fd, view)
            if count <= 0: raise OSError('known hosts write failed')
            view = view[count:]
        os.close(fd); fd = -1
        command = ['/usr/bin/ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'IdentityAgent=none', '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none', '-o', 'PermitLocalCommand=no', '-o', 'CanonicalizeHostname=no', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + name, '-i', str(key), 'root@' + HOST, remote]
        result = runner(command, input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=True, env=CLEAN_ENV)
        if result.stdout != expected: raise ValueError('unexpected staging response')
    finally:
        if fd >= 0: os.close(fd)
        os.unlink(name)


INSTALL_BOOTSTRAP = r"""import hashlib,os,pathlib,stat
root=pathlib.Path('/root'); stage=root/'getprio-host-stage'; lock=root/'getprio-runtime-lock'
for directory in (pathlib.Path('/'),root,stage,lock):
    info=directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & (0o077 if directory in (stage,lock) else 0o022): raise ValueError('unsafe directory')
def verified(file,digest,limit):
    fd=os.open(file,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > limit: raise ValueError('unsafe file')
        with os.fdopen(os.dup(fd),'rb') as stream: data=stream.read(limit+1)
        if len(data)!=info.st_size or hashlib.sha256(data).hexdigest()!=digest: raise ValueError('file mismatch')
    finally: os.close(fd)
verified(pathlib.Path('/etc/machine-id'),'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94',128)
verified(lock/'getprio-runtime-lock.py','632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf',1048576)
verified(stage/'production-host-install.py','dee5724142ba8d1b7ebfadd7ab7a6a648c5fd8031b8ae229c1ee468d7ba87543',4194304)
os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','5','--','/usr/bin/python3','-I',str(stage/'production-host-install.py')])"""


def remote_python(source):
    encoded = base64.b64encode(source).decode('ascii')
    expression = "import base64;exec(compile(base64.b64decode('" + encoded + "'),'<verified-program>','exec'))"
    return 'exec /usr/bin/python3 -I -c ' + shlex.quote(expression)


def deliver(receiver, payload, key, runner=subprocess.run):
    transport(remote_python(receiver), payload, key, b'Reviewed program stage created; installation not started\n', runner)


def install(key, runner=subprocess.run):
    transport(remote_python(INSTALL_BOOTSTRAP.encode('ascii')), b'', key,
              b'Protected programs installed; pending retained by wrapper on uncertainty\n', runner)


def initialize_source(directory, data, key, runner=subprocess.run):
    bootstrap = read_file(directory / 'production-source-bootstrap.py', os.getuid())
    if hashlib.sha256(bootstrap).hexdigest() != SOURCE_BOOTSTRAP_SHA256: raise ValueError('source bootstrap mismatch')
    if len(data) > MAX_FILE or hashlib.sha256(data).hexdigest() != SOURCE_BUNDLE_SHA256: raise ValueError('source bundle mismatch')
    encoded = base64.b64encode(bootstrap).decode('ascii')
    expression = "import base64;exec(compile(base64.b64decode('" + encoded + "'),'<source-bootstrap>','exec'))"
    old = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','5','--','/usr/bin/python3','-I',str(stage/'production-host-install.py')])"
    new = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','5','--','/usr/bin/python3','-I','-c'," + repr(expression) + "])"
    if INSTALL_BOOTSTRAP.count(old) != 1: raise ValueError('bootstrap template mismatch')
    program = INSTALL_BOOTSTRAP.replace(old, new).encode('ascii')
    transport(remote_python(program), data, key, b'Observed source baseline verified\n', runner)


def initialize_baselines(directory, key, runner=subprocess.run):
    bootstrap = read_file(directory / 'production-baseline-bootstrap.py', os.getuid())
    initializer = read_file(directory / 'production-baseline-initialize.cjs', os.getuid())
    if hashlib.sha256(bootstrap).hexdigest() != BASELINE_BOOTSTRAP_SHA256 or hashlib.sha256(initializer).hexdigest() != BASELINE_INITIALIZER_SHA256:
        raise ValueError('baseline program mismatch')
    encoded = base64.b64encode(bootstrap).decode('ascii')
    expression = "import base64;exec(compile(base64.b64decode('" + encoded + "'),'<baseline-bootstrap>','exec'))"
    old = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','5','--','/usr/bin/python3','-I',str(stage/'production-host-install.py')])"
    new = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','5','--','/usr/bin/python3','-I','-c'," + repr(expression) + "])"
    if INSTALL_BOOTSTRAP.count(old) != 1: raise ValueError('bootstrap template mismatch')
    program = INSTALL_BOOTSTRAP.replace(old, new).encode('ascii')
    transport(remote_python(program), initializer, key, b'Baselines verified\n', runner, timeout=360)


def recover_baselines(directory, key, runner=subprocess.run):
    recovery = read_file(directory / 'production-baseline-recovery.py', os.getuid())
    bootstrap = read_file(directory / 'production-baseline-bootstrap.py', os.getuid())
    initializer = read_file(directory / 'production-baseline-initialize.cjs', os.getuid())
    if hashlib.sha256(recovery).hexdigest() != BASELINE_RECOVERY_SHA256 or hashlib.sha256(bootstrap).hexdigest() != BASELINE_BOOTSTRAP_SHA256 or hashlib.sha256(initializer).hexdigest() != BASELINE_INITIALIZER_SHA256:
        raise ValueError('baseline program mismatch')
    encoded = base64.b64encode(recovery).decode('ascii')
    expression = "import base64;exec(compile(base64.b64decode('" + encoded + "'),'<baseline-recovery>','exec'))"
    old = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','5','--','/usr/bin/python3','-I',str(stage/'production-host-install.py')])"
    new = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I','-c'," + repr(expression) + "])"
    if INSTALL_BOOTSTRAP.count(old) != 1: raise ValueError('bootstrap template mismatch')
    program = INSTALL_BOOTSTRAP.replace(old, new).encode('ascii')
    payload = len(bootstrap).to_bytes(4, 'big') + bootstrap + initializer
    transport(remote_python(program), payload, key, b'Baseline recovery verified\n', runner, timeout=360)


def main():
    if sys.argv[1:] == ['--stage']:
        receiver, payload = prepare(pathlib.Path(__file__).resolve().parent, os.getuid())
        deliver(receiver, payload, KEY)
        print('Reviewed program stage created; installation not started')
    elif sys.argv[1:] == ['--install']:
        install(KEY)
        print('Protected programs installed')
    elif sys.argv[1:] == ['--source']:
        initialize_source(pathlib.Path(__file__).resolve().parent, sys.stdin.buffer.read(MAX_FILE + 1), KEY)
        print('Observed source baseline verified')
    elif sys.argv[1:] == ['--baselines-recover']:
        recover_baselines(pathlib.Path(__file__).resolve().parent, KEY)
        print('Baseline recovery verified')
    elif sys.argv[1:] == ['--baselines']:
        initialize_baselines(pathlib.Path(__file__).resolve().parent, KEY)
        print('Baselines verified')
    else:
        raise ValueError('explicit action required')


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Operation unavailable; preserve and inspect host stage and pending state before retry', file=sys.stderr)
        sys.exit(1)

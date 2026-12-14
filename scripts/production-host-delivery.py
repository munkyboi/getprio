#!/usr/bin/env python3
"""Deliver the pinned production staging receiver and program archive.

The checked SSH host key authenticates transport. The remote receiver validates
host identity before any staging. The user must independently freeze writers and
trust this caller/interpreter; failures may leave a stage for review. This does
not invoke the installer or change a running service.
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


def deliver(receiver, payload, key, runner=subprocess.run):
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
        encoded = base64.b64encode(receiver).decode('ascii')
        expression = "import base64;exec(compile(base64.b64decode('" + encoded + "'),'<verified-stage>','exec'))"
        remote = 'exec /usr/bin/python3 -I -c ' + shlex.quote(expression)
        command = ['/usr/bin/ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'IdentityAgent=none', '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none', '-o', 'PermitLocalCommand=no', '-o', 'CanonicalizeHostname=no', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + name, '-i', str(key), 'root@' + HOST, remote]
        result = runner(command, input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=120, check=True, env=CLEAN_ENV)
        if result.stdout != b'Reviewed program stage created; installation not started\n': raise ValueError('unexpected staging response')
    finally:
        if fd >= 0: os.close(fd)
        os.unlink(name)


def main():
    if sys.argv[1:] != ['--stage']: raise ValueError('explicit staging action required')
    directory = pathlib.Path(__file__).resolve().parent
    receiver, payload = prepare(directory, os.getuid())
    deliver(receiver, payload, KEY)
    print('Reviewed program stage created; installation not started')


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Delivery unavailable; preserve and inspect any host stage before retry', file=sys.stderr)
        sys.exit(1)

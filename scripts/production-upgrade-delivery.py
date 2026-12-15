#!/usr/bin/env python3
"""Held delivery for a fixed launcher upgrade; uncertain outcomes require inspection."""
import base64
import hashlib
import json
import os
import pathlib
import re
import selectors
import signal
import stat
import subprocess
import tempfile
import time
import types

HERE = pathlib.Path(__file__).resolve().parent
DELIVERY_SHA = '2c6c7791e86d098ee58306c6db476dd7aab4b68b33d0e98ddcab500320c063c3'
LOADER_SHA = 'c9a5b2531e10feb12f539d15d6ec4c7d2fbbc0de4abbc22df8f453cc117f5dc5'
OLD_INSTALLER = 'dee5724142ba8d1b7ebfadd7ab7a6a648c5fd8031b8ae229c1ee468d7ba87543'
CURRENT_INSTALLER = 'd1f9bddb91f39be829e7b3de279d4b9153f61ecefff06d1e47165b5bab1851ae'
OLD_HELPER = '422ba0f661b34a1c99acecf3bb6c176fff7643b3baab05533ce4537a0e9fe966'
NEW_HELPER = 'cf2fe67c26485564eaa35a0aa6115acd06f30248bfac382db44a889909ac6cca'


def local_module(name, expected):
    fd = os.open(HERE / name, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > 4 * 1024 * 1024: raise ValueError('unsafe local program')
        with os.fdopen(os.dup(fd), 'rb') as stream: data = stream.read(4 * 1024 * 1024 + 1)
        if len(data) != info.st_size or hashlib.sha256(data).hexdigest() != expected: raise ValueError('local program mismatch')
    finally:
        os.close(fd)
    module = types.ModuleType('verified_' + name.replace('-', '_').replace('.', '_'))
    module.__file__ = str(HERE / name)
    exec(compile(data, module.__file__, 'exec'), module.__dict__)
    return module, data


def prepare(identifier, mode, directory=HERE):
    if not re.fullmatch(r'[a-f0-9]{24}', identifier or '') or mode not in ('upgrade', 'recover', 'complete'): raise ValueError('invalid request')
    delivery, _ = local_module('production-host-delivery.py', DELIVERY_SHA)
    loader, source = local_module('production-launcher-upgrade-loader.py', LOADER_SHA)
    files = {}
    for name in loader.SUPPLIED:
        filename = {'caller': 'production-launcher-upgrade-command.cjs', 'primitive': 'production-launcher-upgrade.cjs'}.get(name, name)
        data = delivery.read_file(directory / filename, os.getuid())
        if hashlib.sha256(data).hexdigest() != loader.PINS[name]: raise ValueError('upgrade file mismatch')
        files[name] = base64.b64encode(data).decode('ascii')
    payload = json.dumps({'id': identifier, 'mode': mode, 'files': files}, separators=(',', ':')).encode()
    if len(payload) > 16 * 1024 * 1024: raise ValueError('payload too large')
    return delivery, source, payload


def generate(delivery, loader, mode):
    if mode not in ('upgrade', 'recover', 'complete'): raise ValueError('invalid mode')
    encoded = base64.b64encode(loader).decode('ascii')
    expression = "import base64;n={'__name__':'verified_upgrade_loader'};exec(compile(base64.b64decode('"+encoded+"'),'<verified-upgrade>','exec'),n);n['main']()"
    template = delivery.INSTALL_BOOTSTRAP
    expected = "verified(stage/'production-host-install.py','" + CURRENT_INSTALLER + "',4194304)"
    replacement = "verified(stage/'production-host-install.py','" + OLD_INSTALLER + "',4194304)"
    if template.count(expected) != 1 or template.count(delivery.LOCKED_INSTALL_EXEC) != 1: raise ValueError('bootstrap template mismatch')
    template = template.replace(expected, replacement)
    if mode == 'upgrade':
        target = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','5','--','/usr/bin/python3','-I','-c'," + repr(expression) + "])"
    else:
        # No pending marker is removed; only a fixed, pinned recovery helper's
        # lock acquisition function is used. Frozen writers are required.
        target = """import fcntl,types
file=lock/'production-source-install-recovery.py'
fd=os.open(file,os.O_RDONLY|os.O_NOFOLLOW)
try:
 info=os.fstat(fd)
 if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_nlink!=1 or info.st_mode&0o022 or info.st_size>4194304: raise ValueError('unsafe recovery helper')
 with os.fdopen(os.dup(fd),'rb') as stream: data=stream.read(4194305)
 if len(data)!=info.st_size or hashlib.sha256(data).hexdigest() not in (""" + repr(OLD_HELPER) + ',' + repr(NEW_HELPER) + """ ): raise ValueError('recovery helper mismatch')
finally: os.close(fd)
m=types.ModuleType('verified_recovery');m.__file__=str(file);exec(compile(data,str(file),'exec'),m.__dict__)
def action(fd):
 os.environ['GETPRIO_RUNTIME_LOCK_FD']=str(fd)
 exec(compile(""" + repr(expression) + """,'<verified-expression>','exec'),{})
m.with_pending_lock(lock,action)"""
    return delivery.remote_python(template.replace(delivery.LOCKED_INSTALL_EXEC, target).encode('ascii'))



def bounded_runner(args, *, input=None, stdout=None, stderr=None, timeout, check, env):
    # Local temporary input is unlinked by TemporaryFile and contains only
    # authenticated program bytes. Output is bounded before it enters memory.
    with tempfile.TemporaryFile() as source:
        if input is not None: source.write(input)
        source.seek(0)
        child = subprocess.Popen(args, stdin=source, stdout=subprocess.PIPE, stderr=stderr,
                                 env=env, start_new_session=True)
        output = bytearray(); deadline = time.monotonic() + timeout
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining): raise TimeoutError('transport timeout; inspect remote state')
                    part = os.read(child.stdout.fileno(), min(4097 - len(output), 4096))
                    if not part: break
                    output.extend(part)
                    if len(output) > 4096: raise ValueError('transport output too large')
            remaining = deadline - time.monotonic()
            if remaining <= 0: raise TimeoutError('transport timeout; inspect remote state')
            code = child.wait(timeout=remaining)
            if check and code: raise subprocess.CalledProcessError(code, args)
            return subprocess.CompletedProcess(args, code, bytes(output), None)
        finally:
            child.stdout.close()
            if child.returncode is None:
                try: os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError: pass
                child.wait(timeout=10)


def deliver(identifier, mode, key, directory=HERE, runner=None):
    delivery, loader, payload = prepare(identifier, mode, directory)
    command = generate(delivery, loader, mode)
    kwargs = {'runner': bounded_runner if runner is None else runner}
    expected = b'recovered\n' if mode == 'recover' else b'verified\n'
    delivery.transport(command, payload, key, expected, timeout=420, **kwargs)


if __name__ == '__main__':
    raise SystemExit('Upgrade delivery remains held pending isolated verification')

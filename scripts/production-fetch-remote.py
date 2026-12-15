#!/usr/bin/env python3
"""Build the fixed lock-held remote release command from authenticated inputs."""
import base64
import hashlib
import importlib.util
import os
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
FETCH_SHA = '7dbf24403c08d130453555203b6fd457abf1cedc42bec9805b64db471c1e0e4d'
SOURCE_SHA = '10e9a1015be0afdfe3debd07bd017da09c35f3a0b89c061e1e0dc7afb038792d'
STAGED_INSTALLER_CURRENT = 'd1f9bddb91f39be829e7b3de279d4b9153f61ecefff06d1e47165b5bab1851ae'
STAGED_INSTALLER_PREVIOUS = 'dee5724142ba8d1b7ebfadd7ab7a6a648c5fd8031b8ae229c1ee468d7ba87543'


def release_bootstrap(template):
    # The installer is verified but not executed on the release path. Support
    # the existing protected stage as well as new installations during upgrade.
    current = "verified(stage/'production-host-install.py','" + STAGED_INSTALLER_CURRENT + "',4194304)"
    if template.count(current) != 1: raise ValueError('bootstrap installer pin mismatch')
    check = """installer_fd=os.open(stage/'production-host-install.py',os.O_RDONLY|os.O_NOFOLLOW)
try:
    installer_info=os.fstat(installer_fd)
    if not stat.S_ISREG(installer_info.st_mode) or installer_info.st_uid != 0 or installer_info.st_nlink != 1 or installer_info.st_mode & 0o022 or installer_info.st_size > 4194304: raise ValueError('unsafe installer')
    with os.fdopen(os.dup(installer_fd),'rb') as stream: installer_data=stream.read(4194305)
    if len(installer_data)!=installer_info.st_size or hashlib.sha256(installer_data).hexdigest() not in (%r,%r): raise ValueError('installer mismatch')
finally: os.close(installer_fd)""" % (STAGED_INSTALLER_CURRENT, STAGED_INSTALLER_PREVIOUS)
    return template.replace(current, check)


def generate(args, directory=HERE):
    if len(args) != 5 or not re.fullmatch(r'[a-f0-9]{24}', args[0]) or not re.fullmatch(r'[a-f0-9]{40}', args[1]) or not re.fullmatch(r'[a-f0-9]{64}', args[2]) or not re.fullmatch(r'[1-9]\d{0,9}', args[3], re.ASCII) or int(args[3]) > 512 * 1024 * 1024 or not re.fullmatch(r'[a-f0-9]{64}', args[4]): raise ValueError('invalid request')
    spec = importlib.util.spec_from_file_location('host_delivery', directory / 'production-host-delivery.py')
    delivery = importlib.util.module_from_spec(spec); spec.loader.exec_module(delivery)
    fetch = delivery.read_file(directory / 'production-fetch-release.py', os.getuid())
    source = delivery.read_file(directory / 'production-source-bootstrap.py', os.getuid())
    if hashlib.sha256(fetch).hexdigest() != FETCH_SHA or hashlib.sha256(source).hexdigest() != SOURCE_SHA: raise ValueError('program mismatch')
    fetch64 = base64.b64encode(fetch).decode('ascii'); source64 = base64.b64encode(source).decode('ascii')
    expression = '''import base64,pathlib,types
lock=pathlib.Path('/root/getprio-runtime-lock')
def load(name,data):
 m=types.ModuleType(name.replace('-','_').replace('.','_'));m.__file__=str(lock/name);exec(compile(data,m.__file__,'exec'),m.__dict__);return m
source=load('production-source-bootstrap.py',base64.b64decode(%r))
recovery=source.load_recovery(lock);contents=recovery.verified_programs(lock,recovery.PROGRAMS)
verifier=load('production-stage-verifier.py',contents['production-stage-verifier.py'])
installer=load('production-source-install.py',contents['production-source-install.py'])
fetch=load('production-fetch-release.py',base64.b64decode(%r))
fetch.run(%r,verifier,installer)
''' % (source64, fetch64, args)
    replacement = "os.execv('/usr/bin/python3',['/usr/bin/python3','-I',str(lock/'getprio-runtime-lock.py'),'--lock-file',str(lock/'writer.lock'),'--timeout','30','--','/usr/bin/python3','-I','-c'," + repr(expression) + "])"
    if delivery.INSTALL_BOOTSTRAP.count(delivery.LOCKED_INSTALL_EXEC) != 1: raise ValueError('bootstrap template mismatch')
    outer = release_bootstrap(delivery.INSTALL_BOOTSTRAP).replace(delivery.LOCKED_INSTALL_EXEC, replacement).encode('ascii')
    return delivery.remote_python(outer)


if __name__ == '__main__':
    try: print(generate(sys.argv[1:]))
    except Exception:
        print('Protected release request unavailable', file=sys.stderr); sys.exit(1)

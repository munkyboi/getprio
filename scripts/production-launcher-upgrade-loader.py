#!/usr/bin/env python3
"""Held upgrade loader. Delivery, Python and system libraries must be trusted."""
import base64
import hashlib
import json
import os
import pathlib
import re
import signal
import subprocess
import sys

LOCK = pathlib.Path('/root/getprio-runtime-lock')
PINS = {
    'bootstrap': 'bc54fe3b70c0ff7ea6f75423a1043f962863c07d80bec6fb8d2eb4ff96fd244b',
    'command': 'd13674dda9c5c409afcff8a52265b1c50ee4ce0f1b46598317e7ab14a79de33a',
    'closure': '1a3a0ef75f885ea4a5e2de698aaf431bd8aaf461c2c48ff6231a2deba417eec3',
    'caller': 'ca428b0961419d7c05b114ba22e654522dc4dd9cfdcd51d7f50aa7e38661c60e',
    'primitive': '8d63651c0bc4627f8a619fe410492466109d02e828f98fb867c3c8e054c492b1',
    'production-release-launcher.cjs': '7f037ee26a954521b40e92c8cc39c10b28f3ef684ab6c4db48f67716ac55ab7d',
    'production-backend-bridge.cjs': '818f27d1006134987375509d8c3200cbb62dd627c65870339717fa3a37da16ee',
    'production-backend-adapter.py': '24190521f26d295b0d211a135f6fb7859324e1ac2389aa75a83e1d88ab3723e4',
    'production-release-pm2.py': '8cc224cd15efb15cf8036b3d343c5c3cfa3a0c31e680cbf072e15cdb6fe6299f',
    'maintenance-622-bounded.py': '497790fa24cac6dd2127c7d58af6f4ebf761848d70476b461668929f4e53d823',
    'production-source-install-recovery.py': 'cf2fe67c26485564eaa35a0aa6115acd06f30248bfac382db44a889909ac6cca',
}
SUPPLIED = tuple(k for k in PINS if k not in ('bootstrap', 'command', 'closure'))
# Pinned invocation graph: verifyBoundary and fixedRoots use Node builtins;
# closure inventory and the upgrade modules perform synchronous filesystem
# operations only. Any pin or callback change requires a fresh process audit.
NODE_SOURCE = r'''const fs=require('fs'),Module=require('module');
const p=JSON.parse(fs.readFileSync(0,'utf8'));
function load(name){const m=new Module('/root/getprio-runtime-lock/'+name,module);m.filename='/root/getprio-runtime-lock/'+name;m.paths=[];m._compile(Buffer.from(p.files[name==='caller.cjs'?'caller':'primitive'],'base64').toString('utf8'),m.filename);return m.exports}
const command=require('/root/getprio-runtime-lock/production-release-command.cjs');
const closure=require('/root/getprio-runtime-lock/production-runtime-closure.cjs');
const binding=load('caller.cjs').makeInstalled({primitive:load('primitive.cjs'),command,closure});
const lockFd=Number(process.env.GETPRIO_RUNTIME_LOCK_FD);
const replacements=Object.fromEntries(Object.entries(p.files).filter(([n])=>!['caller','primitive'].includes(n)).map(([n,v])=>[n,Buffer.from(v,'base64')]));
const value=p.mode==='upgrade'?binding.upgrade({id:p.id,lockFd,replacements}):binding.recover({id:p.id,lockFd,completed:p.mode==='complete'});
if(value!=='verified' && value!=='recovered')throw Error('Unexpected result');process.stdout.write(value+'\n');'''


def read_protected(file, limit, private=False):
    import stat
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022 or (private and stat.S_IMODE(info.st_mode) != 0o600) or info.st_size > limit:
            raise ValueError('unsafe input')
        chunks = []
        remaining = info.st_size
        while remaining:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk: raise ValueError('short input')
            chunks.append(chunk); remaining -= len(chunk)
        return b''.join(chunks)
    finally:
        os.close(fd)


def checked(data, pin):
    if hashlib.sha256(data).hexdigest() != pin: raise ValueError('input mismatch')
    return data


def unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value: raise ValueError('duplicate key')
        value[key] = item
    return value


def validate_payload(raw):
    payload = json.loads(raw, object_pairs_hook=unique_object)
    if not isinstance(payload, dict) or set(payload) != {'id', 'mode', 'files'} or not isinstance(payload['id'], str) or not re.fullmatch(r'[a-f0-9]{24}', payload['id']) or payload['mode'] not in ('upgrade', 'recover', 'complete'):
        raise ValueError('invalid request')
    files = payload['files']
    if not isinstance(files, dict) or set(files) != set(SUPPLIED): raise ValueError('invalid files')
    for name in SUPPLIED:
        value = files[name]
        if not isinstance(value, str) or len(value) > 6 * 1024 * 1024: raise ValueError('invalid file')
        decoded = base64.b64decode(value, validate=True)
        if len(decoded) > 4 * 1024 * 1024: raise ValueError('file too large')
        checked(decoded, PINS[name])
    return payload



def run_node(raw, fd, node='/usr/bin/node', source=NODE_SOURCE, timeout=300):
    env = {'PATH': '/usr/bin:/bin', 'HOME': '/root', 'GETPRIO_RUNTIME_LOCK_FD': str(fd)}
    process = subprocess.Popen([node, '-e', source], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, env=env, pass_fds=(fd,), start_new_session=True)
    try:
        process.communicate(input=raw, timeout=timeout)
    except BaseException as error:
        # The unreaped leader anchors its process group while it is signalled.
        if process.returncode is None:
            try: os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError: pass
        try: process.communicate(timeout=10)
        except BaseException as cleanup_error:
            raise RuntimeError('uncertain descendants; inspect pending operation') from cleanup_error
        if isinstance(error, subprocess.TimeoutExpired):
            raise TimeoutError('upgrade timed out; inspect pending operation') from error
        raise RuntimeError('upgrade interrupted; inspect pending operation') from error
    if process.returncode != 0: raise ValueError('upgrade failed')
    try: os.killpg(process.pid, 0)
    except ProcessLookupError: return
    raise RuntimeError('uncertain descendants; inspect pending operation')


def main():
    # A verified fixed transport must invoke this code with a bounded input and
    # the existing writer-lock descriptor. Do not retry uncertain outcomes.
    if len(sys.argv) != 1: raise ValueError('invalid arguments')
    raw = sys.stdin.buffer.read(16 * 1024 * 1024 + 1)
    if len(raw) > 16 * 1024 * 1024: raise ValueError('input too large')
    payload = validate_payload(raw)
    bootstrap_path = LOCK / 'production-release-bootstrap.py'
    bootstrap = checked(read_protected(bootstrap_path, 4 * 1024 * 1024), PINS['bootstrap'])
    namespace = {'__name__': 'verified_bootstrap', '__file__': str(bootstrap_path)}
    exec(compile(bootstrap, str(bootstrap_path), 'exec'), namespace)
    fd = int(os.environ.get('GETPRIO_RUNTIME_LOCK_FD', '-1'))
    namespace['validate_request'](payload['id'], '0' * 40, '0' * 64, fd)
    namespace['validate_lock'](fd)
    baseline = read_protected(LOCK / 'production-runtime-baseline.json', 64 * 1024 * 1024, private=True)
    namespace['verify_node'](json.loads(baseline))
    checked(read_protected(LOCK / 'production-release-command.cjs', 4 * 1024 * 1024), PINS['command'])
    checked(read_protected(LOCK / 'production-runtime-closure.cjs', 4 * 1024 * 1024), PINS['closure'])
    namespace['validate_lock'](fd)
    run_node(raw, fd)
    print('verified' if payload['mode'] != 'recover' else 'recovered')


if __name__ == '__main__':
    # Held until an authenticated transport and isolated end-to-end rehearsal
    # have established this loader's trust chain and interruption handling.
    print('Authenticated upgrade loader is not enabled', file=sys.stderr)
    sys.exit(1)

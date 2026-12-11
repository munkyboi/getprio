#!/usr/bin/python3
"""WIP: disposable VM composed release rehearsal; never run before review."""
import fcntl
import hashlib
import json
import os
import shutil
import time
import pathlib
import re
import subprocess
import sys

if os.geteuid() != 0 or not os.environ.get('GETPRIO_GUEST_NET_NAMESPACE', '').startswith('net:['):
    raise SystemExit('trusted VM launcher required')
if os.readlink('/proc/self/ns/net') == os.environ['GETPRIO_GUEST_NET_NAMESPACE']:
    raise SystemExit('isolated network namespace required')
if os.getcwd() != '/root':
    raise SystemExit('private working directory required')
mounts = [line.split() for line in open('/proc/self/mountinfo')]
for target in ('/root', '/var/www'):
    matches = [row for row in mounts if row[4] == target]
    if len(matches) != 1 or matches[0][matches[0].index('-') + 1] != 'tmpfs':
        raise SystemExit('private tmpfs required')
    if any(row[4].startswith(target + '/') for row in mounts):
        raise SystemExit('nested mount refused')
    if os.listdir(target):
        raise SystemExit('private tmpfs must start empty')
status = dict(line.strip().split(':', 1) for line in open('/proc/self/status') if ':' in line)
if int(status['CapEff'].strip(), 16) or int(status['CapBnd'].strip(), 16) or status['NoNewPrivs'].strip() != '1':
    raise SystemExit('capability boundary')
for fd in os.listdir('/proc/self/fd'):
    try:
        if os.readlink('/proc/self/fd/' + fd).startswith('socket:'):
            raise SystemExit('inherited socket refused')
    except FileNotFoundError:
        pass
links = json.loads(subprocess.check_output(['/usr/sbin/ip', '-json', 'link']))
if [item['ifname'] for item in links] != ['lo']:
    raise SystemExit('unexpected network interface')
for family in ('-4', '-6'):
    if subprocess.check_output(['/usr/sbin/ip', family, 'route', 'show']).strip():
        raise SystemExit('network route refused')


# Launcher must create these private mounts before dropping capabilities.
for target, kind in (('/usr/bin', 'overlay'), ('/usr/lib/node_modules', 'tmpfs')):
    rows = [r for r in mounts if r[4] == target]
    if len(rows) != 1 or rows[0][rows[0].index('-') + 1] != kind:
        raise SystemExit('private tool mount missing')

raw_inputs = os.environ.get('GETPRIO_VM_INPUT', '')
if not re.fullmatch(r'/tmp/getprio-release-compose-input-[A-Za-z0-9]+', raw_inputs):
    raise SystemExit('private input path required')
inputs = pathlib.Path(raw_inputs)
pins = {
    'production-release-launcher.cjs':'1c3e210d32d252ab3bd2b208332e4f52a2de444506a4f6e76aa948ede9e01a3a',
    'production-static-transaction.cjs':'1d05bd8938c18e2a05fd8eaac9fcfbf07862dac2d76a8bedfe1d17476a729644',
    'production-backend-adapter.py':'dec6dee2d7f322ef3f42bef5a4e52f68acf7cdfdaee76455c18ba38333a43df5',
    'production-release-pm2.py':'741924147218b138e544143dd6c96c5e6b197efab44cad3c505d5285f6356a1d',
    'production-backend-bridge.cjs':'447c66b0d83936a8ab6d9879c0b367d10f107517b83849050135f976c6b4c481',
    'production-release-coordinator.cjs':'3bd75d1bf23ad3c136fa0fe67d1cb8073cb97afe53ca9f2fb732d64473cc598f',
    'production-deploy-preflight.cjs':'ded2c6681d47182077182d9f9495ee07c2ef102484491cc83c03748e00a0c865',
    'maintenance-622-bounded.py':'0715bd85629e923a9e451ec2748002370caa534283b452ec94a95353a0bd743a',
    'getprio-runtime-lock.py':'632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf',
}
if inputs.is_symlink() or not inputs.is_dir() or inputs.stat().st_uid != 0 or inputs.stat().st_mode & 0o077:
    raise SystemExit('unsafe input directory')
root = pathlib.Path('/var/www/getprio')
lock = pathlib.Path('/root/getprio-runtime-lock')
root.mkdir(mode=0o755)
lock.mkdir(mode=0o700)
machine = hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest().encode()
for name, expected in pins.items():
    item = inputs / name
    if item.is_symlink() or not item.is_file() or item.stat().st_uid != 0 or item.stat().st_mode & 0o022:
        raise SystemExit('unsafe input file')
    data = item.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise SystemExit('input hash mismatch')
    if name in ('production-static-transaction.cjs', 'production-backend-adapter.py'):
        marker = b'0' * 64
        if data.count(marker) != 1:
            raise SystemExit('machine pin placeholder mismatch')
        data = data.replace(marker, machine, 1)
    (lock / name).write_bytes(data)
    (lock / name).chmod(0o600)
(lock / 'writer.lock').write_bytes(b'')
(lock / 'writer.lock').chmod(0o600)
(lock / 'installation.complete').write_bytes(b'getprio-runtime-lock-v1\n')
(lock / 'installation.complete').chmod(0o600)
ident = 'a' * 24
stage = lock / ('static-stage.' + ident)
stage.mkdir(mode=0o700)
surfaces = {'frontend':'frontend/dist', 'customer':'frontend/dist-customer', 'vendor':'frontend/dist-vendor', 'platform':'platform-dashboard/dist', 'developer':'developer-portal/dist'}
for name, relative in surfaces.items():
    target = root / relative
    target.mkdir(parents=True, mode=0o755)
    (target / 'index.html').write_text('old-' + name)
    item = stage / name
    item.mkdir(mode=0o755)
    (item / 'index.html').write_text('new-' + name)
backend = root / 'backend'
backend.mkdir(mode=0o755)
(root / '.env').write_text('JWT_SECRET=' + 'x'*32 + '\nLEGACY_SHARED_SECRET_COMPATIBILITY=true\n')
(root / '.env').chmod(0o600)
(root / 'package.json').write_text('{"private":true,"workspaces":["backend"]}')
(backend / 'package.json').write_text('{"name":"fixture","scripts":{"start":"node src/server.cjs"}}')
source = backend / 'src'
candidate = backend / ('.release-stage.' + ident)
source.mkdir(); candidate.mkdir()
server = "require('http').createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({status:'ok'}))}).listen(5000,'127.0.0.1');\n"
(source / 'server.cjs').write_text(server + '// old\n')
(candidate / 'server.cjs').write_text(server + '// new\n')
pm2home = pathlib.Path('/root/.pm2')
pm2home.mkdir(mode=0o700)
env = {'HOME':'/root', 'PATH':'/usr/bin:/bin', 'PM2_HOME':str(pm2home)}
pm2 = ['/usr/bin/node', '/usr/lib/node_modules/pm2/bin/pm2']
for label, executable in (('node', '/usr/bin/node'), ('bash', '/usr/bin/bash'), ('npm', '/usr/bin/npm')):
    try:
        info = os.stat(executable)
        print(f'FIXTURE_ACCESS {label} executable={int(os.access(executable, os.X_OK))} mode={info.st_mode & 0o777:03o}', file=sys.stderr)
    except OSError:
        print(f'FIXTURE_ACCESS {label} unavailable', file=sys.stderr)
for label, item in (('pm2root', '/root/.pm2'), ('module-root', '/usr/lib/node_modules'),
                    ('pm2dir', '/usr/lib/node_modules/pm2'), ('pm2bin', '/usr/lib/node_modules/pm2/bin'),
                    ('pm2entry', '/usr/lib/node_modules/pm2/bin/pm2')):
    try:
        info = os.stat(item)
        print(f'FIXTURE_PATH {label} access={int(os.access(item, os.R_OK if label == "pm2entry" else os.X_OK))} mode={info.st_mode & 0o777:03o} uid0={int(info.st_uid == 0)}', file=sys.stderr)
    except OSError:
        print(f'FIXTURE_PATH {label} unavailable', file=sys.stderr)
with open('/usr/lib/node_modules/pm2/bin/pm2', 'rb') as file:
    first = file.readline(128)
print('FIXTURE_INTERPRETER pm2=' + ('env-node' if first == b'#!/usr/bin/env node\n' else 'other'), file=sys.stderr)
for target in ('/usr/bin', '/usr/lib/node_modules', '/root'):
    row = next(item for item in mounts if item[4] == target)
    options = set(row[5].split(',')) | set(row[row.index('-') + 3].split(','))
    label = {'/usr/bin':'bin', '/usr/lib/node_modules':'modules', '/root':'root'}[target]
    print(f'FIXTURE_MOUNT {label} noexec={int("noexec" in options)}', file=sys.stderr)

def command(args, timeout=30):
    result = subprocess.run(pm2 + args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        combined = (result.stderr + result.stdout).decode('utf8', errors='replace')
        for token in ('MODULE_NOT_FOUND', 'EACCES', 'ENOENT', 'EPERM', 'ENOSPC', 'EADDRINUSE'):
            if token in combined:
                print('PM2 diagnostic: ' + token, file=sys.stderr)
        for action in ('spawn', 'open', 'mkdir', 'access', 'chmod', 'connect'):
            if re.search(r'\b' + action + r'\b', combined):
                print('PM2 action: ' + action, file=sys.stderr)
        for prefix in ('/root/.pm2', '/usr/lib/node_modules', '/usr/bin/node', '/usr/bin/bash', '/usr/bin/npm', '/usr/bin', '/var/www/getprio'):
            if prefix in combined:
                print('PM2 path class: ' + prefix, file=sys.stderr)
        raise RuntimeError('private PM2 command failed')
    return result

def app():
    rows = json.loads(command(['jlist']).stdout)
    if len(rows) != 1 or rows[0].get('name') != 'getprio-api':
        raise RuntimeError('private PM2 inventory changed')
    return rows[0]

def pid_exists(pid):
    return pathlib.Path('/proc') .joinpath(str(pid)).exists()

def process_table():
    text = subprocess.check_output(['/usr/bin/ps', '-eo', 'pid=,ppid='], env=env, timeout=5).decode()
    return {int(line.split()[0]): int(line.split()[1]) for line in text.splitlines() if len(line.split()) == 2}

def descendants(pid, table):
    found = {pid}
    while True:
        expanded = found | {child for child, parent in table.items() if parent in found}
        if expanded == found: return found
        found = expanded

def listener_pids():
    result = subprocess.run(['/usr/bin/lsof', '-nP', '-t', '-iTCP:5000', '-sTCP:LISTEN'], env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
    if result.returncode not in (0, 1) or result.stderr.strip():
        raise RuntimeError('listener identity unavailable')
    return {int(line) for line in result.stdout.splitlines()}

def process_identity(pid):
    text = (pathlib.Path('/proc') / str(pid) / 'stat').read_text()
    return text[text.rfind(')') + 2:].split()[19]  # starttime after comm

def daemon():
    raw = (pm2home / 'pm2.pid').read_text().strip()
    if not raw.isdigit() or int(raw) < 2:
        raise RuntimeError('private daemon identity missing')
    pid = int(raw)
    cmd = (pathlib.Path('/proc') / raw / 'cmdline').read_bytes()
    penv = (pathlib.Path('/proc') / raw / 'environ').read_bytes().split(b'\0')
    if b'PM2' not in cmd or b'PM2_HOME=/root/.pm2' not in penv:
        raise RuntimeError('private daemon identity mismatch')
    return pid

started = False
writer_completed = False
try:
    command(['start', '/usr/bin/bash', '--name', 'getprio-api', '--cwd', str(root), '--', '-c', 'npm --workspace backend run start'])
    started = True
    row = app()
    worker = row.get('pid')
    if not isinstance(worker, int) or worker < 2 or row.get('pm2_env', {}).get('status') != 'online':
        raise RuntimeError('private worker unavailable')
    daemon_pid = daemon()
    daemon_start = process_identity(daemon_pid)
    deadline = time.monotonic() + 20
    while True:
        try:
            subprocess.run(['/usr/bin/curl', '-fsS', '--max-time', '1', 'http://127.0.0.1:5000/'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
            break
        except subprocess.CalledProcessError:
            if time.monotonic() >= deadline: raise
            time.sleep(.2)
    initial_owned = descendants(worker, process_table())
    initial_listeners = listener_pids()
    if not initial_listeners or not initial_listeners <= initial_owned:
        raise RuntimeError('initial listener ancestry unverified; retain fixture')
    initial_identities = {pid: process_identity(pid) for pid in initial_owned}
    script = r'''
const l=require('/root/getprio-runtime-lock/production-release-launcher.cjs');
const id='a'.repeat(24),fd=Number(process.env.GETPRIO_RUNTIME_LOCK_FD);
const context={root:'/var/www/getprio',stage:'/root/getprio-runtime-lock/static-stage.'+id,state:'/root/getprio-runtime-lock/static-state.'+id};
const parse=(text)=>Object.fromEntries(text.trim().split('\n').filter(Boolean).map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)]}));
if(l.inspectLocked(context,fd,parse)!=='verified-current-configuration')throw Error('inspection failed');
const fs=require('node:fs'),root='/root/candidate-config';fs.mkdirSync(root,{mode:0o700});fs.mkdirSync(root+'/backend',{mode:0o700});fs.copyFileSync('/var/www/getprio/.env',root+'/.env');fs.chmodSync(root+'/.env',0o600);
const inherited=l.capturePm2Environment();
if(l.inspectCandidateLocked(context,fd,parse,root,inherited)!=='verified-candidate-configuration')throw Error('candidate inspection failed');
fs.writeFileSync(root+'/backend/.env.local','GOOGLE_CLIENT_SECRET=synthetic-drift\n',{mode:0o600});
try { l.inspectCandidateLocked(context,fd,parse,root,inherited); throw Error('drift accepted'); } catch(e) { if(e.message!=='Effective OAuth configuration changed; refusing deployment')throw e; }
try { l.release(); throw Error('release permitted'); } catch(e) { if(e.message!=='Release integration incomplete')throw e; }
'''
    result = subprocess.run(['/usr/bin/python3','-I',str(lock / 'getprio-runtime-lock.py'),'--lock-file',str(lock / 'writer.lock'),'--timeout','5','--','/usr/bin/node','-e',script], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240)
    if result.returncode:
        diagnostic = re.search(rb'(?m)^FIXTURE_BACKEND:(pm2-command|pm2-inventory|pm2-cwd|pm2-executable|pm2-offline|pm2-pid|listener-unavailable|listener-ancestry|listener-parent|unsafe-tool|pm2-binary|RuntimeError|ValueError|PermissionError|FileNotFoundError|TimeoutExpired|CalledProcessError|other)$', result.stderr)
        if diagnostic: print('FIXTURE_BACKEND:' + diagnostic.group(1).decode('ascii'), file=sys.stderr)
        raise RuntimeError('composed transaction failed; retain private state')
    writer_completed = True
    if '// old' not in (source / 'server.cjs').read_text(): raise RuntimeError('source changed')
    for name, relative in surfaces.items():
        if (root / relative / 'index.html').read_text() != 'old-' + name: raise RuntimeError('static target changed')
    print('PASS synthetic real lock and current configuration inspection')
finally:
    if started:
        if not writer_completed:
            raise RuntimeError('writer or daemon state uncertain; retain fixture')
        # Only the recorded private daemon and sole app may be stopped. A
        # timeout or failed identity check deliberately retains the fixture.
        if daemon() != daemon_pid or process_identity(daemon_pid) != daemon_start:
            raise RuntimeError('private daemon identity changed; retain fixture')
        row = app()
        meta = row.get('pm2_env') or {}
        if meta.get('pm_cwd') != str(root) or meta.get('pm_exec_path') != '/usr/bin/bash':
            raise RuntimeError('private worker identity changed; retain fixture')
        last_worker = row.get('pid')
        if not isinstance(last_worker, int) or last_worker < 2:
            raise RuntimeError('private worker missing; retain fixture')
        owned = descendants(last_worker, process_table())
        listeners = listener_pids()
        if not listeners or not listeners <= owned:
            raise RuntimeError('private listener ancestry unverified; retain fixture')
        identities = dict(initial_identities)
        identities.update({pid: process_identity(pid) for pid in owned})
        command(['kill'], timeout=20)
        deadline = time.monotonic() + 10
        def live_owned():
            for pid, start in identities.items():
                try:
                    if process_identity(pid) == start: return True
                except FileNotFoundError:
                    pass
            return False
        while pid_exists(daemon_pid) or live_owned() or listener_pids():
            if time.monotonic() >= deadline:
                raise RuntimeError('private process exit uncertain; retain fixture')
            time.sleep(.1)

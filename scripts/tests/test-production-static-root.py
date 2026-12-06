#!/usr/bin/python3
"""Disposable VM root-boundary test with synthetic paths and source only."""
import fcntl
import hashlib
import json
import os
import pathlib
import subprocess

if os.geteuid() != 0 or not os.environ.get('GETPRIO_GUEST_NET_NAMESPACE', '').startswith('net:['):
    raise SystemExit('trusted VM launcher required')
if os.readlink('/proc/self/ns/net') == os.environ['GETPRIO_GUEST_NET_NAMESPACE']:
    raise SystemExit('isolated network namespace required')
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

inputs = pathlib.Path('/tmp/getprio-static-root-fixture-v2')
source = inputs / 'static-redacted.cjs'
wrapper = inputs / 'getprio-runtime-lock.py'
if hashlib.sha256(source.read_bytes()).hexdigest() != '1d05bd8938c18e2a05fd8eaac9fcfbf07862dac2d76a8bedfe1d17476a729644':
    raise SystemExit('static fixture source mismatch')
if hashlib.sha256(wrapper.read_bytes()).hexdigest() != '632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf':
    raise SystemExit('runtime wrapper mismatch')

root = pathlib.Path('/var/www/getprio')
runtime = pathlib.Path('/root/getprio-runtime-lock')
root.mkdir(mode=0o755)
runtime.mkdir(mode=0o700)
ident = 'a' * 24
stage = runtime / ('static-stage.' + ident)
stage.mkdir(mode=0o700)
surfaces = {'frontend':'frontend/dist', 'customer':'frontend/dist-customer',
            'vendor':'frontend/dist-vendor', 'platform':'platform-dashboard/dist',
            'developer':'developer-portal/dist'}
for name, relative in surfaces.items():
    destination = root / relative
    destination.mkdir(parents=True, mode=0o755)
    (destination / 'index.html').write_text('old-' + name)
    staged = stage / name
    staged.mkdir(mode=0o755)
    (staged / 'index.html').write_text('new-' + name)
(runtime / 'writer.lock').write_bytes(b'')
(runtime / 'writer.lock').chmod(0o600)
(runtime / 'installation.complete').write_bytes(b'getprio-runtime-lock-v1\n')
(runtime / 'installation.complete').chmod(0o600)

script = r"""
const fs=require('node:fs'),crypto=require('node:crypto'),Module=require('node:module');
const source=fs.readFileSync(process.argv[1],'utf8');
const machine=crypto.createHash('sha256').update(fs.readFileSync('/etc/machine-id')).digest('hex');
const marker="const PRODUCTION_MACHINE_SHA='"+'0'.repeat(64)+"';";
if(!source.includes(marker))throw Error('synthetic machine marker missing');
const m=new Module(process.argv[1],module);m.filename=process.argv[1];m.paths=module.paths;
m._compile(source.replace(marker,"const PRODUCTION_MACHINE_SHA='"+machine+"';"),process.argv[1]);
const t=m.exports,fd=Number(process.env.GETPRIO_RUNTIME_LOCK_FD),id='a'.repeat(24);
const ctx={root:'/var/www/getprio',stage:'/root/getprio-runtime-lock/static-stage.'+id,state:'/root/getprio-runtime-lock/static-state.'+id};
const entries=t.stagedInventory(ctx),digest=crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
const anchor=t.prepareProduction(ctx,fd,digest);t.publishProduction(ctx,fd,anchor);
for(const [name,dir] of Object.entries(t.SURFACES))if(fs.readFileSync(ctx.root+'/'+dir+'/index.html','utf8')!=='new-'+name)throw Error('publish mismatch');
t.recoverProduction(ctx,fd,anchor);
for(const [name,dir] of Object.entries(t.SURFACES))if(fs.readFileSync(ctx.root+'/'+dir+'/index.html','utf8')!=='old-'+name)throw Error('recover mismatch');
if(!fs.existsSync('/root/getprio-runtime-lock/operation.pending'))throw Error('pending missing');
"""
result = subprocess.run(['/usr/bin/python3', '-I', str(wrapper), '--lock-file', str(runtime / 'writer.lock'),
                         '--timeout', '5', '--', '/usr/bin/node', '-e', script, str(source)],
                        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                        timeout=30, check=False, env={'PATH': '/usr/bin:/bin', 'HOME': '/root'})
if result.returncode:
    raise SystemExit('private static root transaction failed: ' + result.stderr.decode(errors='replace')[-1200:])
if (runtime / 'operation.pending').exists():
    raise SystemExit('successful wrapper did not clear pending')
print('PASS synthetic root static prepare/publish/recover through merged lock wrapper')

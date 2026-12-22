"""Disposable guest: synthetic PGs, actual bridge and fresh renewal components."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import shutil
import subprocess
import sys
from types import SimpleNamespace

sys.dont_write_bytecode = True
_common_spec = importlib.util.spec_from_file_location('renew_fixture_common', pathlib.Path(__file__).with_name('sandbox-fresh-renew-fixture-common.py'))
_common = importlib.util.module_from_spec(_common_spec); _common_spec.loader.exec_module(_common)
source, root, unit, sandbox_pid, prod_port, prod_unit, password, prod, key, sand, fp = _common.setup(sys.argv)
checkout, bridge_dir, control, etc, key_dir, main_unit, operator_path, gate = _common.prepare_operator(source, root, unit, prod_port, password, prod, key, sand, fp, instrument=True)
timer_unit = main_unit.removesuffix('.service') + '.timer'
for name in (main_unit, timer_unit):
    if subprocess.run(['/usr/bin/systemctl', 'show', name, '-p', 'LoadState', '--value'], check=True, stdout=subprocess.PIPE).stdout.strip() == b'loaded':
        raise ValueError('fixture unit already exists')
subprocess.run(['/usr/bin/systemd-run', '--quiet', '--on-active=1s', '--on-unit-inactive=3s',
                '--timer-property=AccuracySec=1s', '--unit', main_unit.removesuffix('.service'),
                '--property=Type=oneshot', '--property=User=root', '--property=Group=root', '--property=UMask=0077',
                '--property=PrivateTmp=yes', '--property=NoNewPrivileges=yes', '--property=TimeoutStartSec=120',
                '--property=KillMode=control-group', '/usr/bin/python3', '-I', str(operator_path), '--renew'],
               check=True, timeout=15)
def show(name, prop):
    return subprocess.run(['/usr/bin/systemctl', 'show', name, '-p', prop, '--value'],
                          check=True, stdout=subprocess.PIPE, timeout=5).stdout.decode().strip()
invocation = show(timer_unit, 'InvocationID')
if not re.fullmatch(r'[a-f0-9]{32}', invocation): raise ValueError('UNCERTAIN: timer identity unavailable')
identity_file = root / 'timer-unit-id'; identity_file.write_text(invocation); identity_file.chmod(0o600)
spec = importlib.util.spec_from_file_location('synthetic_renew_receipt', checkout / 'scripts/sandbox-fresh-renew.py')
renew = importlib.util.module_from_spec(spec); spec.loader.exec_module(renew)
control_fd = renew.open_owned_directory(str(control), 0)
import time
try:
    seen = set(); deadline = time.monotonic() + 40
    while len(seen) < 2:
        if show(timer_unit, 'InvocationID') != invocation or time.monotonic() >= deadline:
            raise ValueError('UNCERTAIN: timer did not renew twice')
        try:
            generation = renew.verify_previous_generation(control_fd, [str(etc), str(key_dir)],
                         ['sandbox-isolation-baseline.json', 'role.json'], 0, 0)
            if generation is not None: seen.add(generation)
        except (ValueError, FileNotFoundError): pass
        time.sleep(.1)
    if show(timer_unit, 'InvocationID') != invocation: raise ValueError('timer identity changed')
    # Run the real baseline readers against fixture files, with only their fixed
    # /etc path redirected and the clock advanced to the generated expiry.
    check_expiry = r"""const fs=require('node:fs'), path=require('node:path');
const root=process.argv[1], etc=process.argv[2], release='a'.repeat(40);
for (const name of ['lstatSync','openSync']) { const original=fs[name]; fs[name]=function(p,...args) {
  if (typeof p==='string' && (p==='/etc/getprio' || p.startsWith('/etc/getprio/'))) p=etc+p.slice('/etc/getprio'.length);
  return original.call(this,p,...args); }; }
const base=require(path.join(root,'backend/src/services/sandboxBaseline')).loadSandboxBaseline;
const key=require(path.join(root,'backend/src/services/sandboxKeyAuthorityBaseline')).loadSandboxKeyBaseline;
const current=base(release); key(release); Date.now=()=>current.expiresAt;
for (const load of [base,key]) { let refused=false; try { load(release); } catch { refused=true; } if (!refused) process.exit(1); }
"""
    subprocess.run(['/usr/bin/node', '-e', check_expiry, str(checkout), str(etc)],
                   check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    # Simulate an unresolved prior publication while holding the real fixture lock.
    lock = os.open(control / 'renew.lock', os.O_RDWR | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if show(main_unit, 'MainPID') != '0': raise ValueError('renewal active before failure injection')
        before_invocation = show(main_unit, 'InvocationID')
        paths = [control / 'renew-complete.json', etc / 'sandbox-isolation-baseline.json', key_dir / 'role.json']
        prior = [path.read_bytes() for path in paths]
        marker = renew.begin_pending(control_fd)
        marker_bytes = (control / 'renew.pending').read_bytes()
    finally: os.close(lock)
    deadline = time.monotonic() + 20
    while True:
        current_invocation = show(main_unit, 'InvocationID')
        if (re.fullmatch(r'[a-f0-9]{32}', current_invocation) and current_invocation != before_invocation and
                show(main_unit, 'Result') == 'exit-code' and show(main_unit, 'MainPID') == '0' and
                gate.is_file() and gate.read_text() == current_invocation): break
        if show(timer_unit, 'InvocationID') != invocation or time.monotonic() >= deadline:
            raise ValueError('UNCERTAIN: pending renewal was not refused')
        time.sleep(.1)
    failed_id = root / 'failed-unit-id'; failed_id.write_text(current_invocation); failed_id.chmod(0o600)
    info = os.stat('renew.pending', dir_fd=control_fd, follow_symlinks=False)
    if ((info.st_dev, info.st_ino) != marker or (control / 'renew.pending').read_bytes() != marker_bytes or
            [path.read_bytes() for path in paths] != prior or bridge_dir.exists()):
        raise ValueError('failed renewal changed committed state')
finally: os.close(control_fd)
print('PASS: timer renewed twice, readers refused expiry, and pending renewal preserved state')

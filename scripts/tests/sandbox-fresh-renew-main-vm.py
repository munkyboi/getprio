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
checkout, bridge_dir, control, etc, key_dir, main_unit, operator_path, gate = _common.prepare_operator(source, root, unit, prod_port, password, prod, key, sand, fp, instrument=False)
if subprocess.run(['/usr/bin/systemctl', 'show', main_unit, '-p', 'LoadState', '--value'], check=True, stdout=subprocess.PIPE).stdout.strip() == b'loaded':
    raise ValueError('fixture renewal unit already exists')
subprocess.run(['/usr/bin/systemd-run', '--quiet', '--no-block', '--unit', main_unit.removesuffix('.service'),
                '--property=Type=oneshot', '--property=RemainAfterExit=yes', '--property=User=root', '--property=Group=root', '--property=UMask=0077',
                '--property=PrivateTmp=yes', '--property=NoNewPrivileges=yes', '--property=TimeoutStartSec=120',
                '--property=KillMode=control-group', '/usr/bin/python3', '-I', str(operator_path), '--renew'],
               check=True, timeout=15)
def show(prop):
    return subprocess.run(['/usr/bin/systemctl', 'show', main_unit, '-p', prop, '--value'],
                          check=True, stdout=subprocess.PIPE, timeout=5).stdout.decode().strip()
invocation = show('InvocationID')
if not re.fullmatch(r'[a-f0-9]{32}', invocation): raise ValueError('UNCERTAIN: renewal unit identity unavailable')
identity_file = root / 'renew-unit-id'; identity_file.write_text(invocation); identity_file.chmod(0o600)
import time
deadline = time.monotonic() + 135
while show('ActiveState') in ('activating', 'deactivating') or show('SubState') in ('running', 'start'):
    if show('InvocationID') != invocation or time.monotonic() >= deadline: raise ValueError('UNCERTAIN: renewal unit did not finish')
    time.sleep(.2)
if show('InvocationID') != invocation or show('Result') != 'success' or show('MainPID') != '0':
    raise ValueError('renewal unit failed or changed')
spec = importlib.util.spec_from_file_location('synthetic_renew_receipt', checkout / 'scripts/sandbox-fresh-renew.py')
renew = importlib.util.module_from_spec(spec); spec.loader.exec_module(renew)
# Receipt validation below uses the actual renewal reader.
control_fd = renew.open_owned_directory(str(control), 0)
try:
    if renew.verify_previous_generation(control_fd, [str(etc), str(key_dir)],
            ['sandbox-isolation-baseline.json', 'role.json'], 0, 0) is None or bridge_dir.exists():
        raise ValueError('renewal receipt or cleanup invalid')
finally: os.close(control_fd)
print('PASS: synthetic systemd invoked real renewal operator and committed baselines')

#!/usr/bin/env python3
"""Disposable Linux guest only: systemd oneshot timeout kills its cgroup."""
import os
import pathlib
import re
import secrets
import subprocess
import sys
import time


def worker(directory):
    child = subprocess.Popen(['/usr/bin/python3', '-c', 'import time; time.sleep(60)'])
    proc = pathlib.Path('/proc', str(child.pid))
    raw = (proc / 'stat').read_text(encoding='ascii')
    start = raw[raw.rfind(')') + 2:].split()[19]
    cgroups = (proc / 'cgroup').read_text(encoding='ascii').splitlines()
    if len(cgroups) != 1 or not cgroups[0].startswith('0::/system.slice/gps-renew-test-'):
        raise ValueError('unexpected worker cgroup')
    (directory / 'child.identity').write_text(f'{child.pid}\n{start}\n{cgroups[0][3:]}\n', encoding='ascii')
    time.sleep(60)


def main():
    if os.geteuid() != 0 or len(sys.argv) != 2: raise ValueError('invalid fixture')
    root = pathlib.Path(sys.argv[1])
    if not root.is_absolute() or root.is_symlink() or not root.is_dir() or root.stat().st_uid != 0 or root.stat().st_mode & 0o077:
        raise ValueError('invalid fixture directory')
    ident = secrets.token_hex(12); unit = 'gps-renew-test-' + ident + '.service'
    assert re.fullmatch(r'gps-renew-test-[a-f0-9]{24}\.service', unit)
    command = ['/usr/bin/systemd-run', '--unit=' + unit, '--wait', '--property=Type=oneshot',
               '--property=RuntimeMaxSec=2', '--property=TimeoutStartSec=2', '--property=TimeoutStopSec=2',
               '--property=KillMode=control-group', '/usr/bin/python3', str(pathlib.Path(__file__).resolve()), '--worker', str(root)]
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError('fixture outcome uncertain; retain unit and data') from error
    if result.returncode == 0: raise ValueError('timeout unexpectedly succeeded')
    lines = (root / 'child.identity').read_text(encoding='ascii').splitlines()
    if len(lines) != 3 or not all(re.fullmatch(r'[1-9][0-9]*', value) for value in lines[:2]) or lines[2] != '/system.slice/' + unit:
        raise ValueError('invalid child identity')
    proc = pathlib.Path('/proc', lines[0])
    if proc.exists():
        raw = (proc / 'stat').read_text(encoding='ascii')
        if raw[raw.rfind(')') + 2:].split()[19] == lines[1]: raise ValueError('fixture child still exists')
    cgroup = pathlib.Path('/sys/fs/cgroup') / lines[2].lstrip('/')
    if cgroup.exists() and (cgroup / 'cgroup.procs').read_text(encoding='ascii').strip(): raise ValueError('fixture cgroup not empty')
    state = subprocess.run(['/usr/bin/systemctl', 'show', unit, '--property=ActiveState', '--value'],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5).stdout.decode().strip()
    if state not in ('inactive', 'failed', ''): raise ValueError('fixture unit still active')
    subprocess.run(['/usr/bin/systemctl', 'reset-failed', unit], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=True)
    print('PASS: systemd terminated the owned fixture child on timeout')


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--worker': worker(pathlib.Path(sys.argv[2]))
    else: main()

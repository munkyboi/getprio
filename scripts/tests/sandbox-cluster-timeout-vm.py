#!/usr/bin/env python3
"""Disposable Linux VM only: synthetic relay timeout and process-group cleanup."""
import importlib.util
import pathlib
import subprocess
import sys
import time
from unittest.mock import patch

module_path = pathlib.Path(sys.argv[1]).resolve()
if not module_path.is_file(): raise SystemExit(2)
spec = importlib.util.spec_from_file_location('cluster_init_fixture', module_path)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
actual_popen = subprocess.Popen
created = []

class TimedProcess:
    def __init__(self, process): self.process = process; self.first = True
    @property
    def pid(self): return self.process.pid
    @property
    def returncode(self): return self.process.returncode
    def communicate(self, **kwargs):
        if self.first:
            self.first = False; kwargs['timeout'] = 0.3
        return self.process.communicate(**kwargs)

def start(*args, **kwargs):
    process = actual_popen(*args, **kwargs); created.append(process.pid)
    return TimedProcess(process)

with patch.object(module.subprocess, 'Popen', side_effect=start):
    try:
        # No lock file or production data: fd 0 is already open and inherited.
        module.run_initdb(['/usr/bin/dash','-c','/usr/bin/cat | exec "$@"','fixture','/usr/bin/sleep','30'],
                          'synthetic-password-not-production', {'PATH':'/usr/bin:/bin'}, 0)
        raise AssertionError('timeout did not fail')
    except ValueError as error:
        if str(error) != 'cluster initialization timed out': raise
if len(created) != 1: raise AssertionError('unexpected process count')
group = str(created[0])
for _ in range(50):
    output = subprocess.check_output(['/usr/bin/ps','-eo','pgid=,stat='], text=True)
    alive = [row for row in output.splitlines() if row.split() and row.split()[0] == group and not row.split()[1].startswith('Z')]
    if not alive: break
    time.sleep(0.1)
else: raise AssertionError('synthetic relay process group remains active')
print('PASS: timed-out synthetic relay process group was killed and reaped.')

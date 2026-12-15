"""Disposable guest only: contain direct-unshare diagnostic in owned cgroup."""
import importlib.util
import os
import pathlib
import sys
import tempfile

if os.geteuid() != 0 or sys.platform != 'linux':
    raise SystemExit('Requires root in disposable Linux guest')
source = pathlib.Path(sys.argv[1]).resolve(strict=True)
def load(name):
    spec = importlib.util.spec_from_file_location(name, source / 'scripts' / (name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module
cgroup = load('sandbox-reference-cgroup')
ipc = load('sandbox-reference-ipc')
supervisor = load('sandbox-reference-supervisor')
fixture = pathlib.Path(tempfile.mkdtemp(prefix='getprio-unshare-runner.', dir='/var/tmp'))
print('Retained synthetic runner:', fixture, flush=True)
diagnostic = open(fixture / 'stderr', 'wb')
original_popen = ipc.subprocess.Popen
def diagnostic_popen(*args, **kwargs):
    kwargs['stderr'] = diagnostic
    return original_popen(*args, **kwargs)
ipc.subprocess.Popen = diagnostic_popen
fd = os.open('/sys/fs/cgroup', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    initial = os.fstat(fd); identity = initial.st_dev, initial.st_ino
    def verify_parent(handle):
        current = os.fstat(handle)
        return (current.st_dev, current.st_ino) == identity and current.st_uid == 0
    argv = (sys.executable, str(source / 'scripts/sandbox-reference-cgroup-child.py'),
            sys.executable, str(source / 'scripts/tests/sandbox-reference-reopen-negative-vm.py'), str(source))
    try:
        supervisor.run_reference(cgroup=cgroup, ipc=ipc, parent_fd=fd, verify_parent=verify_parent,
                                 verify_boundary=lambda: True, argv=argv, operation_id='a'*64,
                                 request={}, timeout=10)
    except ConnectionResetError:
        pass  # Diagnostic emits no IPC response; inspect its synthetic stderr.
    except ValueError as exc:
        if str(exc) != 'Reference IPC ended early':
            raise
    else:
        raise ValueError('Unexpected diagnostic response')
finally:
    os.close(fd); diagnostic.close()

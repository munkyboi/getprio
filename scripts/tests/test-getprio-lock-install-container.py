"""Root-mode test confined to a disposable, disconnected container only."""
import hashlib
import importlib.util
import os
import pathlib
import stat
import subprocess
import sys
import unittest


def require_disposable_container():
    if os.geteuid() != 0 or not pathlib.Path('/run/.containerenv').is_file():
        raise RuntimeError('disposable root container required')
    uid_map = [tuple(map(int, line.split())) for line in pathlib.Path('/proc/self/uid_map').read_text().splitlines()]
    if (not uid_map or any(len(row) != 3 or row[0] < 0 or row[1] <= 0 or row[2] <= 0 for row in uid_map)
            or not any(inside == 0 for inside, _, _ in uid_map)):
        raise RuntimeError('rootless user namespace required')
    mounts = {}
    for line in pathlib.Path('/proc/self/mountinfo').read_text().splitlines():
        left, right = line.split(' - ', 1)
        fields = left.split()
        mounts[fields[4]] = (set(fields[5].split(',')), right.split()[0])
    if 'ro' not in mounts.get('/', (set(), ''))[0]:
        raise RuntimeError('container root filesystem must be read-only')
    for mount in ('/root', '/etc'):
        if mounts.get(mount, (set(), ''))[1] != 'tmpfs':
            raise RuntimeError('private tmpfs required')
        nested = sorted((path, value[1]) for path, value in mounts.items() if path.startswith(mount + '/'))
        if nested:
            raise RuntimeError(f'nested mounts are forbidden: {nested!r}')
    if set(os.listdir('/sys/class/net')) != {'lo'}:
        raise RuntimeError('container must have no network interface')
    root_entries = set(os.listdir('/root'))
    etc_entries = set(os.listdir('/etc'))
    if root_entries or etc_entries:
        known = {'resolv.conf', 'hosts', 'hostname'}
        raise RuntimeError('private tmpfs must start empty: '
                           f'root_count={len(root_entries)} etc_count={len(etc_entries)} '
                           f'resolv_conf={"resolv.conf" in etc_entries} '
                           f'hosts={"hosts" in etc_entries} hostname={"hostname" in etc_entries} '
                           f'other_etc_count={len(etc_entries - known)}')


# This guard runs before importing installer code or writing any fixture file.
require_disposable_container()
INSTALLER = pathlib.Path('/fixture/getprio-lock-install.py')
HELPER = pathlib.Path('/fixture/getprio-runtime-lock.py')
if hashlib.sha256(INSTALLER.read_bytes()).hexdigest() != '934236e862b6249495df06c58d16663191867445b9494852094d7148380cbd23':
    raise RuntimeError('unexpected installer bytes')
spec = importlib.util.spec_from_file_location('installer', INSTALLER)
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class DisposableRootInstall(unittest.TestCase):
    def test_real_root_gate_creation_and_lock_handoff(self):
        machine = pathlib.Path('/etc/machine-id')
        machine.write_bytes(b'getprio disposable synthetic machine\n')
        os.chmod(machine, 0o644)
        stage = pathlib.Path('/root/getprio-lock-install-stage')
        stage.mkdir(mode=0o700)
        helper = stage / 'getprio-runtime-lock.py'
        helper.write_bytes(HELPER.read_bytes())
        os.chmod(helper, 0o600)
        target = pathlib.Path('/root/getprio-runtime-lock')
        with self.assertRaisesRegex(ValueError, 'acknowledgement'):
            installer.host_install([])
        with self.assertRaisesRegex(ValueError, 'host identity mismatch'):
            installer.host_install(['--operator-confirmed-writers-frozen'])
        self.assertFalse(target.exists())
        installer.MACHINE_SHA256 = hashlib.sha256(machine.read_bytes()).hexdigest()
        installer.host_install(['--operator-confirmed-writers-frozen'])
        lock = target / 'writer.lock'
        before = lock.stat()
        self.assertEqual(stat.S_IMODE(before.st_mode), 0o600)
        self.assertEqual((target / 'installation.complete').read_bytes(), installer.COMPLETE)
        self.assertFalse((target / 'installation.pending').exists())
        self.assertEqual((target / 'getprio-runtime-lock.py').read_bytes(), HELPER.read_bytes())
        code = 'import os; os.fstat(int(os.environ["GETPRIO_RUNTIME_LOCK_FD"])); assert os.path.exists("/root/getprio-runtime-lock/operation.pending")'
        subprocess.run([sys.executable, str(target / 'getprio-runtime-lock.py'), '--lock-file', str(lock), '--', sys.executable, '-c', code], check=True, timeout=10)
        self.assertFalse((target / 'operation.pending').exists())
        with self.assertRaises(FileExistsError):
            installer.host_install(['--operator-confirmed-writers-frozen'])
        after = lock.stat()
        self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))


if __name__ == '__main__':
    unittest.main()

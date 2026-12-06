import importlib.util
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = SCRIPTS / 'getprio-lock-install.py'
HELPER = SCRIPTS / 'getprio-runtime-lock.py'
spec = importlib.util.spec_from_file_location('installer', SCRIPT)
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class EntryPoint(unittest.TestCase):
    def test_public_entry_point_requires_root_and_acknowledgement(self):
        process = subprocess.run([sys.executable, str(SCRIPT)], capture_output=True, text=True, timeout=5)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn('root and explicit operator freeze acknowledgement required', process.stderr)

    def test_host_gate_rejects_missing_ack_and_wrong_machine_before_install(self):
        with mock.patch.object(installer.os, 'geteuid', return_value=0), mock.patch.object(installer, 'install') as install:
            with self.assertRaisesRegex(ValueError, 'acknowledgement'):
                installer.host_install([])
            install.assert_not_called()
            info = mock.Mock(st_mode=0o100644, st_uid=0)
            with mock.patch.object(installer.os, 'open', return_value=123), mock.patch.object(installer.os, 'fstat', return_value=info), mock.patch.object(installer.os, 'read', return_value=b'wrong-host'), mock.patch.object(installer.os, 'close'):
                with self.assertRaisesRegex(ValueError, 'host identity mismatch'):
                    installer.host_install(['--operator-confirmed-writers-frozen'])
            install.assert_not_called()

    def test_documented_shell_clears_loader_and_python_environment(self):
        runbook = (SCRIPTS / 'GETPRIO-LOCK-INSTALL-RUNBOOK.md').read_text()
        lines = [line.strip() for line in runbook.split('```bash\n', 1)[1].split('```', 1)[0].strip().splitlines()]
        expected = '/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/python3 -I /root/getprio-lock-install-stage/getprio-lock-install.py --operator-confirmed-writers-frozen'
        self.assertEqual(lines[-1], expected)
        command = '\n'.join(lines[:-1]) + "\n/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/python3 -I -c 'import os; assert not any(k.startswith((\"LD_\", \"PYTHON\")) or k == \"GLIBC_TUNABLES\" for k in os.environ)'"
        env = dict(os.environ, PYTHONPATH='/invalid/synthetic', PYTHONFAKE='synthetic', LD_FAKE='synthetic', GLIBC_TUNABLES='synthetic')
        process = subprocess.run(['/bin/bash', '-c', command], env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(process.returncode, 0, process.stderr)


@unittest.skipIf(os.geteuid() == 0, 'private fixture requires nonroot')
class PrivateInstall(unittest.TestCase):
    def test_creation_and_retry_preserve_lock_inode(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-install-') as name:
            root = pathlib.Path(name).resolve()
            installer.private_install(root, HELPER)
            lock = root / 'runtime' / 'writer.lock'
            before = lock.stat()
            self.assertEqual((lock.parent / 'installation.complete').read_bytes(), installer.COMPLETE)
            self.assertFalse((lock.parent / 'installation.pending').exists())
            with self.assertRaises(FileExistsError):
                installer.private_install(root, HELPER)
            after = lock.stat()
            self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))

    def test_bad_helper_and_fsync_failure_fail_closed(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-install-') as name:
            root = pathlib.Path(name).resolve()
            fake = root / 'fake'
            fake.write_text('invalid')
            with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                installer.private_install(root, fake)
            self.assertFalse((root / 'runtime').exists())
            alias = root / 'alias'
            alias.symlink_to(HELPER)
            with self.assertRaises(OSError):
                installer.private_install(root, alias)
            self.assertFalse((root / 'runtime').exists())
            with mock.patch.object(installer.os, 'fsync', side_effect=OSError('injected failure')):
                with self.assertRaises(OSError):
                    installer.private_install(root, HELPER)
            self.assertTrue((root / 'runtime').is_dir())
            with self.assertRaises(FileExistsError):
                installer.private_install(root, HELPER)

    def test_interrupted_completion_keeps_pending_and_refuses_retry(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-install-') as name:
            root = pathlib.Path(name).resolve()
            code = 'import importlib.util,sys; s=importlib.util.spec_from_file_location("i",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.private_install(sys.argv[2],sys.argv[3],fault="after-complete")'
            process = subprocess.run([sys.executable, '-c', code, str(SCRIPT), str(root), str(HELPER)], timeout=5)
            self.assertEqual(process.returncode, 74)
            runtime = root / 'runtime'
            before = (runtime / 'writer.lock').stat()
            self.assertTrue((runtime / 'installation.pending').exists())
            self.assertTrue((runtime / 'installation.complete').exists())
            with self.assertRaises(FileExistsError):
                installer.private_install(root, HELPER)
            after = (runtime / 'writer.lock').stat()
            self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))

    def test_sigkill_retains_lock_and_pending(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-install-') as name:
            root = pathlib.Path(name).resolve()
            code = 'import importlib.util,sys; s=importlib.util.spec_from_file_location("i",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.private_install(sys.argv[2],sys.argv[3],fault="hang-after-lock")'
            child = subprocess.Popen([sys.executable, '-c', code, str(SCRIPT), str(root), str(HELPER)])
            try:
                lock = root / 'runtime' / 'writer.lock'
                end = time.monotonic() + 10
                while not lock.exists() and time.monotonic() < end:
                    time.sleep(.01)
                self.assertTrue(lock.exists())
                before = lock.stat()
                child.send_signal(signal.SIGKILL)
                self.assertEqual(child.wait(timeout=5), -signal.SIGKILL)
                self.assertTrue((lock.parent / 'installation.pending').exists())
                with self.assertRaises(FileExistsError):
                    installer.private_install(root, HELPER)
                after = lock.stat()
                self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=5)

    def test_competing_installers_do_not_replace_the_lock(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-install-') as name:
            root = pathlib.Path(name).resolve()
            code = 'import importlib.util,sys\ns=importlib.util.spec_from_file_location("i",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\ntry: m.private_install(sys.argv[2],sys.argv[3])\nexcept FileExistsError: sys.exit(17)'
            children = []
            try:
                for _ in range(2):
                    children.append(subprocess.Popen([sys.executable, '-c', code, str(SCRIPT), str(root), str(HELPER)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
                statuses = [child.wait(timeout=10) for child in children]
                self.assertEqual(sorted(statuses), [0, 17])
                lock = root / 'runtime' / 'writer.lock'
                before = lock.stat()
                self.assertTrue((lock.parent / 'installation.complete').is_file())
                with self.assertRaises(FileExistsError):
                    installer.private_install(root, HELPER)
                after = lock.stat()
                self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))
            finally:
                for child in children:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=5)

    def test_changed_pending_marker_is_retained(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-install-') as name:
            root = pathlib.Path(name).resolve()
            original = installer.create_file
            def mutate_pending(directory, filename, data):
                original(directory, filename, data)
                if filename == 'installation.complete':
                    fd = os.open('installation.pending', os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW, dir_fd=directory)
                    try: os.write(fd, b'changed')
                    finally: os.close(fd)
            with mock.patch.object(installer, 'create_file', side_effect=mutate_pending):
                with self.assertRaisesRegex(ValueError, 'readback mismatch'):
                    installer.private_install(root, HELPER)
            self.assertEqual((root / 'runtime' / 'installation.pending').read_bytes(), b'changed')


if __name__ == '__main__':
    unittest.main()

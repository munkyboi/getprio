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
SCRIPT = SCRIPTS / 'getprio-lock-bootstrap.py'
HELPER = SCRIPTS / 'getprio-runtime-lock.py'
spec = importlib.util.spec_from_file_location('bootstrap', SCRIPT)
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


class RootRefusal(unittest.TestCase):
    def test_root_refused_before_path_access(self):
        with mock.patch.object(bootstrap.os, 'geteuid', return_value=0):
            with self.assertRaisesRegex(ValueError, 'root execution is not enabled'):
                bootstrap.bootstrap('/nonexistent', HELPER)


@unittest.skipIf(os.geteuid() == 0, 'private fixture requires nonroot')
class PrivateBootstrap(unittest.TestCase):
    def test_private_bootstrap_and_shared_lock(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-bootstrap-') as name:
            root = pathlib.Path(name).resolve()
            bootstrap.bootstrap(root, HELPER)
            runtime = root / 'runtime'
            lock = runtime / 'writer.lock'
            installed = runtime / 'getprio-runtime-lock.py'
            before = lock.stat()
            self.assertEqual(installed.read_bytes(), HELPER.read_bytes())
            self.assertFalse((runtime / 'installation.pending').exists())
            self.assertEqual((runtime / 'installation.complete').read_bytes(), b'getprio-runtime-lock-v1\n')
            child = 'import os; os.fstat(int(os.environ["GETPRIO_RUNTIME_LOCK_FD"])); assert os.path.exists(os.environ["TEST_PENDING"])'
            env = dict(os.environ, TEST_PENDING=str(runtime / 'operation.pending'))
            command = [sys.executable, str(installed), '--require-bootstrap', '--lock-file', str(lock), '--', sys.executable, '-c', child]
            subprocess.run(command, check=True, env=env, timeout=10)
            self.assertFalse((runtime / 'operation.pending').exists())
            (runtime / 'installation.pending').write_text('incomplete')
            self.assertNotEqual(subprocess.run(command, env=env, capture_output=True, timeout=10).returncode, 0)
            (runtime / 'installation.pending').unlink()
            (runtime / 'installation.complete').unlink()
            self.assertNotEqual(subprocess.run(command, env=env, capture_output=True, timeout=10).returncode, 0)
            (runtime / 'installation.complete').write_text('incorrect')
            self.assertNotEqual(subprocess.run(command, env=env, capture_output=True, timeout=10).returncode, 0)
            (runtime / 'installation.complete').unlink()
            (runtime / 'installation.complete').symlink_to('writer.lock')
            self.assertNotEqual(subprocess.run(command, env=env, capture_output=True, timeout=10).returncode, 0)
            with self.assertRaises(FileExistsError):
                bootstrap.bootstrap(root, HELPER)
            after = lock.stat()
            self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))

    def test_interruption_retains_state_and_retry_refuses(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-bootstrap-') as name:
            root = pathlib.Path(name).resolve()
            process = subprocess.run([sys.executable, str(SCRIPT), '--fixture-root', str(root), '--fixture-fault', 'after-lock'], timeout=10)
            self.assertEqual(process.returncode, 73)
            runtime = root / 'runtime'
            before = (runtime / 'writer.lock').stat()
            self.assertTrue((runtime / 'installation.pending').is_file())
            with self.assertRaises(FileExistsError):
                bootstrap.bootstrap(root, HELPER)
            after = (runtime / 'writer.lock').stat()
            self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))

    def test_interruption_before_marker_is_not_retried(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-bootstrap-') as name:
            root = pathlib.Path(name).resolve()
            process = subprocess.run([sys.executable, str(SCRIPT), '--fixture-root', str(root), '--fixture-fault', 'after-mkdir'], timeout=10)
            self.assertEqual(process.returncode, 72)
            self.assertTrue((root / 'runtime').is_dir())
            self.assertFalse((root / 'runtime' / 'installation.pending').exists())
            with self.assertRaises(FileExistsError):
                bootstrap.bootstrap(root, HELPER)

    def test_interruption_after_completion_still_fences_writer(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-bootstrap-') as name:
            root = pathlib.Path(name).resolve()
            process = subprocess.run([sys.executable, str(SCRIPT), '--fixture-root', str(root), '--fixture-fault', 'after-complete'], timeout=10)
            self.assertEqual(process.returncode, 74)
            runtime = root / 'runtime'
            self.assertTrue((runtime / 'installation.pending').exists())
            self.assertTrue((runtime / 'installation.complete').exists())
            result = subprocess.run([sys.executable, str(runtime / 'getprio-runtime-lock.py'), '--require-bootstrap', '--lock-file', str(runtime / 'writer.lock'), '--', sys.executable, '-c', 'raise SystemExit(0)'], capture_output=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)

    def test_wrong_helper_fails_before_directory_creation(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-bootstrap-') as name:
            root = pathlib.Path(name).resolve()
            bad = root / 'bad.py'
            bad.write_text('not the pinned helper')
            with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                bootstrap.bootstrap(root, bad)
            self.assertFalse((root / 'runtime').exists())

    def test_sigkill_retains_incomplete_state_and_inode(self):
        with tempfile.TemporaryDirectory(prefix='getprio-lock-bootstrap-') as name:
            root = pathlib.Path(name).resolve()
            process = subprocess.Popen([sys.executable, str(SCRIPT), '--fixture-root', str(root), '--fixture-fault', 'hang-after-lock'])
            try:
                lock = root / 'runtime' / 'writer.lock'
                deadline = time.monotonic() + 10
                while not lock.exists() and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertTrue(lock.is_file())
                before = lock.stat()
                process.send_signal(signal.SIGKILL)
                self.assertEqual(process.wait(timeout=10), -signal.SIGKILL)
                self.assertTrue((lock.parent / 'installation.pending').is_file())
                with self.assertRaises(FileExistsError):
                    bootstrap.bootstrap(root, HELPER)
                after = lock.stat()
                self.assertEqual((before.st_dev, before.st_ino), (after.st_dev, after.st_ino))
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=10)


if __name__ == '__main__':
    unittest.main()

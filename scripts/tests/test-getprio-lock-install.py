import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = SCRIPTS / 'getprio-lock-install.py'
HELPER = SCRIPTS / 'getprio-runtime-lock.py'
spec = importlib.util.spec_from_file_location('installer', SCRIPT)
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class EntryPoint(unittest.TestCase):
    def test_public_entry_point_is_held(self):
        process = subprocess.run([sys.executable, str(SCRIPT)], capture_output=True, text=True, timeout=5)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn('freeze is not implemented', process.stderr)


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


if __name__ == '__main__':
    unittest.main()

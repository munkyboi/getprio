import hashlib
import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

path = pathlib.Path(__file__).resolve().parents[1] / 'production-source-bootstrap.py'
spec = importlib.util.spec_from_file_location('source_bootstrap', path)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class SourceBootstrapTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name); self.root.chmod(0o700)

    def test_guarded_new_only_bundle(self):
        payload = b'synthetic bundle'; digest = hashlib.sha256(payload).hexdigest(); calls = []
        module.create_bundle(self.root, payload, digest, lambda: calls.append('guard'), os.getuid())
        target = self.root / 'observed-source.bundle'
        self.assertEqual(target.read_bytes(), payload); self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertEqual(calls, ['guard', 'guard'])
        with self.assertRaises(FileExistsError): module.create_bundle(self.root, payload, digest, lambda: None, os.getuid())
        self.assertEqual(target.read_bytes(), payload)

    def test_bad_bundle_or_failed_guard_never_writes(self):
        with self.assertRaisesRegex(ValueError, 'bundle mismatch'): module.create_bundle(self.root, b'bad', '0' * 64, lambda: None, os.getuid())
        def refuse(): raise ValueError('lock missing')
        with self.assertRaisesRegex(ValueError, 'lock missing'): module.create_bundle(self.root, b'bad', '0' * 64, refuse, os.getuid())
        self.assertFalse((self.root / 'observed-source.bundle').exists())

    def test_recovery_loader_checks_exact_bytes_and_nofollow(self):
        file = self.root / 'production-source-install-recovery.py'; data = b'fixture_value = 1\n'; file.write_bytes(data); file.chmod(0o600)
        with mock.patch.object(module, 'RECOVERY_SHA256', hashlib.sha256(data).hexdigest()):
            self.assertEqual(module.load_recovery(self.root, os.getuid()).fixture_value, 1)
            file.write_bytes(b'fixture_value = 2\n')
            with self.assertRaisesRegex(ValueError, 'mismatch'): module.load_recovery(self.root, os.getuid())
            file.unlink(); file.symlink_to(self.root / 'missing')
            with self.assertRaises(OSError): module.load_recovery(self.root, os.getuid())

    def test_local_cli_refuses(self):
        result = subprocess.run([sys.executable, '-I', str(path)], input=b'', capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'retain pending state', result.stderr)


if __name__ == '__main__': unittest.main()

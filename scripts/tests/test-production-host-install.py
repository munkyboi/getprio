import hashlib
import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

path = pathlib.Path(__file__).resolve().parents[1] / 'production-host-install.py'
spec = importlib.util.spec_from_file_location('host_install', path)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name); self.stage = self.root / 'stage'; self.target = self.root / 'target'
        self.stage.mkdir(mode=0o700); self.target.mkdir(mode=0o700)
        self.manifest = {}
        for name, data in (('one.py', b'one'), ('two.py', b'two')):
            item = self.stage / name; item.write_bytes(data); item.chmod(0o600)
            self.manifest[name] = hashlib.sha256(data).hexdigest()

    def test_installs_exact_bytes_and_refuses_existing(self):
        calls = []
        module.install(self.stage, self.target, self.manifest, lambda: calls.append('guard'), os.getuid())
        self.assertEqual((self.target / 'one.py').read_bytes(), b'one')
        self.assertEqual((self.target / 'two.py').stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(calls), 4)
        with self.assertRaisesRegex(ValueError, 'already exists'):
            module.install(self.stage, self.target, self.manifest, lambda: None, os.getuid())
        self.assertEqual((self.target / 'one.py').read_bytes(), b'one')

    def test_bad_stage_or_conflict_writes_nothing(self):
        (self.stage / 'two.py').write_bytes(b'tampered')
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            module.install(self.stage, self.target, self.manifest, lambda: None, os.getuid())
        self.assertEqual(list(self.target.iterdir()), [])
        (self.stage / 'two.py').write_bytes(b'two'); (self.target / 'two.py').write_bytes(b'existing')
        with self.assertRaisesRegex(ValueError, 'already exists'):
            module.install(self.stage, self.target, self.manifest, lambda: None, os.getuid())
        self.assertFalse((self.target / 'one.py').exists())

    def test_interruption_retains_partial_state(self):
        calls = []
        def guard():
            calls.append(1)
            if len(calls) == 3: raise ValueError('interrupted')
        with self.assertRaisesRegex(ValueError, 'interrupted'):
            module.install(self.stage, self.target, self.manifest, guard, os.getuid())
        self.assertTrue((self.target / 'one.py').exists())
        self.assertFalse((self.target / 'two.py').exists())
        with self.assertRaisesRegex(ValueError, 'already exists'):
            module.install(self.stage, self.target, self.manifest, lambda: None, os.getuid())

    def test_private_marker_permissions_and_limit(self):
        marker = self.stage / 'marker'; marker.write_bytes(b'ok'); marker.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'unsafe staged program'):
            module.read_private(self.stage, 'marker', os.getuid(), private=True, limit=4)
        marker.chmod(0o600)
        self.assertEqual(module.read_private(self.stage, 'marker', os.getuid(), private=True, limit=4), b'ok')
        with self.assertRaisesRegex(ValueError, 'unsafe staged program'):
            module.read_private(self.stage, 'marker', os.getuid(), private=True, limit=1)

    def test_uninstalled_cli_refuses(self):
        result = subprocess.run([sys.executable, '-I', str(path)], capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'retain pending state', result.stderr)


if __name__ == '__main__': unittest.main()

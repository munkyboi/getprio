import hashlib
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

MODULE = Path(__file__).resolve().parents[1] / 'production-source-bundle-import.py'
spec = importlib.util.spec_from_file_location('source_bundle_import', MODULE)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class BundleImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.bundle = Path(self.temp.name) / 'bundle'
        self.bundle.write_bytes(b'synthetic bundle')
        self.bundle.chmod(0o600)
        self.digest = hashlib.sha256(self.bundle.read_bytes()).hexdigest()

    def test_atomic_create_failure_does_not_report_success(self):
        calls = []
        def git(_root, args, fd=None, check=True):
            calls.append(args)
            if args[0] == 'show-ref':
                return subprocess.CompletedProcess(args, 1, b'')
            if args[:2] == ['bundle', 'list-heads']:
                return subprocess.CompletedProcess(args, 0, (mod.COMMIT + ' ' + mod.BUNDLE_REF + '\n').encode())
            if args[0] == 'update-ref':
                raise subprocess.CalledProcessError(1, args)
            return subprocess.CompletedProcess(args, 0, b'')
        with mock.patch.object(mod, 'run_git', side_effect=git):
            with self.assertRaises(subprocess.CalledProcessError):
                mod.import_bundle(Path(self.temp.name), self.bundle, self.digest, os.getuid())
        update = next(args for args in calls if args[0] == 'update-ref')
        self.assertEqual(update[-1], '0' * 40)
        self.assertIn('--no-deref', update)
        self.assertTrue(any(args[0] == 'fetch' for args in calls))
        self.assertFalse(any(args[0] == 'rev-parse' for args in calls))

    def test_wrong_digest_refuses_before_git(self):
        with mock.patch.object(mod, 'run_git') as git:
            with self.assertRaisesRegex(ValueError, 'bundle mismatch'):
                mod.import_bundle(Path(self.temp.name), self.bundle, '0' * 64, os.getuid())
        git.assert_not_called()

    def test_existing_ref_refuses_before_import(self):
        with mock.patch.object(mod, 'run_git', return_value=subprocess.CompletedProcess([], 0, b'')) as git:
            with self.assertRaisesRegex(ValueError, 'already exists'):
                mod.import_bundle(Path(self.temp.name), self.bundle, self.digest, os.getuid())
        self.assertEqual(git.call_count, 1)


@unittest.skipUnless(sys.platform.startswith('linux'), 'requires Linux procfs')
class RealGitTests(unittest.TestCase):
    def test_synthetic_incremental_bundle_import(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, target = root / 'source', root / 'target'
            def git(where, *args):
                return subprocess.check_output(['/usr/bin/git', '-C', str(where), *args], stderr=subprocess.DEVNULL).decode().strip()
            source.mkdir()
            git(source, 'init', '-q')
            git(source, 'config', 'user.name', 'Fixture')
            git(source, 'config', 'user.email', 'fixture@example.invalid')
            (source / 'file').write_text('old')
            git(source, 'add', 'file')
            git(source, 'commit', '-qm', 'old')
            old = git(source, 'rev-parse', 'HEAD')
            subprocess.check_call(['/usr/bin/git', 'clone', '-q', str(source), str(target)], stderr=subprocess.DEVNULL)
            (source / 'file').write_text('new')
            git(source, 'commit', '-qam', 'new')
            new = git(source, 'rev-parse', 'HEAD')
            ref = 'refs/heads/fixture'
            git(source, 'update-ref', ref, new)
            bundle = root / 'bundle'
            git(source, 'bundle', 'create', str(bundle), ref, '^' + old)
            bundle.chmod(0o600)
            digest = hashlib.sha256(bundle.read_bytes()).hexdigest()
            with mock.patch.multiple(mod, COMMIT=new, BUNDLE_REF=ref, DEST_REF='refs/getprio/fixture'):
                mod.import_bundle(target, bundle, digest, os.getuid())
            self.assertEqual(git(target, 'rev-parse', 'refs/getprio/fixture'), new)
            self.assertEqual(git(target, 'rev-parse', 'HEAD'), old)
            self.assertEqual((target / 'file').read_text(), 'old')
            git(target, 'symbolic-ref', 'refs/getprio/collision', 'refs/getprio/absent')
            with mock.patch.multiple(mod, COMMIT=new, BUNDLE_REF=ref, DEST_REF='refs/getprio/collision'):
                with self.assertRaises(subprocess.CalledProcessError):
                    mod.import_bundle(target, bundle, digest, os.getuid())
            self.assertEqual(git(target, 'symbolic-ref', 'refs/getprio/collision'), 'refs/getprio/absent')


if __name__ == '__main__':
    unittest.main()

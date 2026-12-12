import importlib.util
import hashlib
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from types import SimpleNamespace

path = pathlib.Path(__file__).resolve().parents[1] / 'production-source-install.py'
spec = importlib.util.spec_from_file_location('source_install', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        subprocess.run(['/usr/bin/git', 'init', '-q', str(self.root)], check=True)
        (self.root / '.git' / 'config').write_text('[core]\n repositoryformatversion = 0\n filemode = true\n bare = false\n logallrefupdates = true\n')
        self.lock = self.root / 'lock'
        self.lock.mkdir(mode=0o700)
        self.events = []
        self.verifier = SimpleNamespace(_locked_production=lambda: self.events.append('lock'),
            trusted_git=lambda: pathlib.Path('/usr/bin/git'),
            assert_staged_backend_matches=lambda root, commit, src: self.events.append('verify'))
        self.importer = SimpleNamespace(COMMIT='a' * 40,
            import_bundle=lambda root, bundle, owner: self.events.append('import'))
        self.initializer = SimpleNamespace(initialize=lambda lock, commit, verify, owner: (verify(commit), self.events.append('baseline')))

    def install(self):
        module.install(self.root, self.lock, self.lock / 'observed-source.bundle', self.verifier, self.importer, self.initializer, os.getuid())

    def test_import_then_verified_baseline_under_lock(self):
        self.install()
        self.assertEqual(self.events, ['lock', 'import', 'lock', 'verify', 'baseline', 'lock'])

    def test_unsafe_git_or_existing_baseline_refuses_before_import(self):
        (self.root / '.git' / 'config').chmod(0o666)
        with self.assertRaisesRegex(ValueError, 'unsafe Git entry'): self.install()
        self.assertEqual(self.events, ['lock'])
        (self.root / '.git' / 'config').chmod(0o644)
        (self.lock / 'production-source-baseline.json').touch()
        with self.assertRaisesRegex(ValueError, 'already exists'): self.install()
        self.assertNotIn('import', self.events)

    def test_git_include_refuses_before_import(self):
        with (self.root / '.git' / 'config').open('a') as file: file.write('\n[include]\n path = /tmp/unknown\n')
        with self.assertRaisesRegex(ValueError, 'unsupported Git configuration'): self.install()
        self.assertNotIn('import', self.events)

    def test_failure_after_import_does_not_initialize(self):
        calls = []
        def guard():
            calls.append('lock')
            if len(calls) == 2:
                raise ValueError('lock lost')
        self.verifier._locked_production = guard
        self.importer.import_bundle = lambda root, bundle, owner: self.events.append('import')
        with self.assertRaisesRegex(ValueError, 'lock lost'): self.install()
        self.assertEqual(self.events, ['import'])

    def test_unreadable_git_tree_refuses(self):
        def broken_walk(_directory, **kwargs):
            kwargs['onerror'](OSError('unreadable'))
            return iter(())
        with mock.patch.object(module.os, 'walk', side_effect=broken_walk):
            with self.assertRaisesRegex(ValueError, 'unreadable'): self.install()
        self.assertNotIn('import', self.events)

    def test_cli_held(self):
        result = subprocess.run([sys.executable, str(path)], capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'remains held', result.stderr)


@unittest.skipUnless(sys.platform.startswith('linux'), 'requires Linux procfs and flock')
class RealGitInstallTests(unittest.TestCase):
    def test_fixed_lock_synthetic_import_and_baseline(self):
        import fcntl
        scripts = path.parent
        def load(name, filename):
            item = importlib.util.spec_from_file_location(name, scripts / filename)
            result = importlib.util.module_from_spec(item); item.loader.exec_module(result)
            return result
        importer = load('bundle_import', 'production-source-bundle-import.py')
        initializer = load('baseline_init', 'production-source-baseline-init.py')
        with tempfile.TemporaryDirectory() as temp:
            parent = pathlib.Path(temp); source = parent / 'source'; root = parent / 'live'; lock = parent / 'lock'
            source.mkdir(); lock.mkdir(mode=0o700)
            def git(where, *args):
                return subprocess.check_output(['/usr/bin/git', '-C', str(where), *args], stderr=subprocess.DEVNULL).decode().strip()
            git(source, 'init', '-q'); git(source, 'config', 'user.name', 'Fixture'); git(source, 'config', 'user.email', 'fixture@example.invalid')
            (source / 'backend/src').mkdir(parents=True); (source / 'backend/src/file').write_text('old')
            git(source, 'add', '.'); git(source, 'commit', '-qm', 'old'); old = git(source, 'rev-parse', 'HEAD')
            subprocess.run(['/usr/bin/git', 'clone', '--no-hardlinks', '-q', str(source), str(root)], check=True, stderr=subprocess.DEVNULL)
            (source / 'backend/src/file').write_text('new'); git(source, 'commit', '-qam', 'new'); new = git(source, 'rev-parse', 'HEAD')
            ref = 'refs/heads/fixture'; git(source, 'update-ref', ref, new)
            bundle = lock / 'observed-source.bundle'; git(source, 'bundle', 'create', str(bundle), ref, '^' + old); bundle.chmod(0o600)
            (root / 'backend/src/file').write_text('new')
            # Avoid a temporary fixture path in Git config; only its key is allowed.
            (root / '.git/config').write_text('[core]\n repositoryformatversion = 0\n filemode = true\n bare = false\n logallrefupdates = true\n')
            pending = lock / 'operation.pending'; pending.write_text('fixture'); pending.chmod(0o600)
            lockfile = lock / 'writer.lock'; fd = os.open(lockfile, os.O_CREAT | os.O_RDWR, 0o600)
            self.addCleanup(os.close, fd); fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            checks = []
            def guard():
                self.assertTrue(pending.exists())
                self.assertIn('FLOCK', pathlib.Path('/proc/self/fdinfo/' + str(fd)).read_text()); checks.append('lock')
            def verify(live, commit, tree):
                expected = subprocess.check_output(['/usr/bin/git', '-C', str(live), 'show', commit + ':backend/src/file'])
                self.assertEqual((tree / 'file').read_bytes(), expected)
            verifier = SimpleNamespace(_locked_production=guard, trusted_git=lambda: pathlib.Path('/usr/bin/git'), assert_staged_backend_matches=verify)
            digest = hashlib.sha256(bundle.read_bytes()).hexdigest()
            original = importer.import_bundle
            def import_fixture(live, data, owner): return original(live, data, digest, owner)
            with mock.patch.multiple(importer, COMMIT=new, BUNDLE_REF=ref, DEST_REF='refs/getprio/fixture', import_bundle=import_fixture):
                module.install(root, lock, bundle, verifier, importer, initializer, os.getuid())
            self.assertEqual(checks, ['lock'] * 3)
            self.assertEqual(git(root, 'rev-parse', 'refs/getprio/fixture'), new)
            self.assertEqual((lock / 'production-source-baseline.json').read_text(), '{"commit":"' + new + '"}')
            self.assertEqual(git(root, 'rev-parse', 'HEAD'), old)
            self.assertTrue(pending.exists())


if __name__ == '__main__': unittest.main()

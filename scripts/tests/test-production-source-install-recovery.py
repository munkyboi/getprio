import importlib.util
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

path = pathlib.Path(__file__).resolve().parents[1] / 'production-source-install-recovery.py'
spec = importlib.util.spec_from_file_location('source_recovery', path)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.lock = pathlib.Path(self.tmp.name); self.lock.chmod(0o700)
        self.events = []; self.commit = 'a' * 40
        self.verifier = SimpleNamespace(_locked_production=lambda: self.events.append('lock'),
            trusted_git=lambda: '/usr/bin/git', assert_staged_backend_matches=lambda *args: self.events.append('verify'))
        self.installer = SimpleNamespace(verify_repository=lambda *args: self.events.append('repository'))
        def git(root, args, check=False):
            return subprocess.CompletedProcess(args, 1 if args[0] == 'symbolic-ref' else 0,
                b'' if args[0] == 'symbolic-ref' else (self.commit + '\n').encode())
        self.importer = SimpleNamespace(COMMIT=self.commit, DEST_REF='refs/getprio/fixture', run_git=git)
        def initialize(lock, commit, verify, owner):
            verify(commit); (lock / 'production-source-baseline.json').write_text(json.dumps({'commit':commit}, separators=(',', ':')))
            (lock / 'production-source-baseline.json').chmod(0o600); self.events.append('initialize')
        self.initializer = SimpleNamespace(initialize=initialize)

    def recover(self):
        return module.recover(self.lock, self.lock, self.verifier, self.importer, self.initializer, self.installer, os.getuid())

    def test_finishes_missing_baseline_only_after_live_verification(self):
        self.assertEqual(self.recover(), 'verified')
        self.assertEqual(self.events, ['lock','repository','lock','verify','initialize','lock'])
        self.assertEqual(self.recover(), 'verified')
        self.assertEqual(self.events.count('initialize'), 1)

    def test_wrong_or_invalid_baseline_refuses(self):
        baseline = self.lock / 'production-source-baseline.json'
        baseline.write_text('{"commit":"wrong"}'); baseline.chmod(0o600)
        with self.assertRaisesRegex(ValueError, 'unexpected source baseline'): self.recover()
        baseline.write_text('{"commit":"a","commit":"a"}')
        with self.assertRaisesRegex(ValueError, 'invalid source baseline'): self.recover()
        self.assertNotIn('initialize', self.events)

    def test_symbolic_or_missing_ref_refuses(self):
        for code in (0, 2):
            self.importer.run_git = lambda root, args, check=False: subprocess.CompletedProcess(args, code, b'')
            with self.assertRaises(ValueError): self.recover()
        self.importer.run_git = lambda root, args, check=False: subprocess.CompletedProcess(args, 1, b'')
        with self.assertRaisesRegex(ValueError, 'unexpected source ref'): self.recover()
        self.assertNotIn('initialize', self.events)

    def test_symlink_baseline_or_live_mismatch_refuses(self):
        baseline = self.lock / 'production-source-baseline.json'
        baseline.symlink_to(self.lock / 'other')
        with self.assertRaises(OSError): self.recover()
        baseline.unlink()
        def mismatch(*args): raise ValueError('live mismatch')
        self.verifier.assert_staged_backend_matches = mismatch
        with self.assertRaisesRegex(ValueError, 'live mismatch'): self.recover()
        self.assertFalse(baseline.exists())

    def test_installed_program_integrity_and_links(self):
        program = self.lock / 'program.py'; program.write_bytes(b'value = 1\n'); program.chmod(0o600)
        expected = {'program.py': hashlib.sha256(program.read_bytes()).hexdigest()}
        self.assertEqual(module.verified_programs(self.lock, expected, os.getuid())['program.py'], b'value = 1\n')
        program.write_bytes(b'value = 2\n')
        with self.assertRaisesRegex(ValueError, 'mismatch'): module.verified_programs(self.lock, expected, os.getuid())
        program.unlink(); program.symlink_to(self.lock / 'missing')
        with self.assertRaises(OSError): module.verified_programs(self.lock, expected, os.getuid())

    def test_pending_lock_acquisition_and_contention(self):
        import fcntl
        for name, data in (('installation.complete', b'getprio-runtime-lock-v1\n'), ('operation.pending', b'pending'), ('writer.lock', b'')):
            item = self.lock / name; item.write_bytes(data); item.chmod(0o600)
        def action(fd):
            self.assertTrue((self.lock / 'operation.pending').exists())
            return os.fstat(fd).st_ino
        inode = module.with_pending_lock(self.lock, action, os.getuid())
        self.assertEqual(inode, (self.lock / 'writer.lock').stat().st_ino)
        self.assertTrue((self.lock / 'operation.pending').exists())
        fd = os.open(self.lock / 'writer.lock', os.O_RDWR)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError): module.with_pending_lock(self.lock, action, os.getuid())
        finally: os.close(fd)
        (self.lock / 'operation.pending').unlink()
        with self.assertRaises(FileNotFoundError): module.with_pending_lock(self.lock, action, os.getuid())

    def test_uninstalled_cli_refuses(self):
        result = subprocess.run([sys.executable, str(path)], capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0); self.assertIn(b'retain pending state', result.stderr)


@unittest.skipUnless(sys.platform.startswith('linux'), 'requires Linux procfs and flock')
class RealRecoveryTests(unittest.TestCase):
    def test_partial_ref_recovery_with_real_git_and_lock(self):
        import fcntl
        scripts = path.parent
        def load(name, filename):
            item = importlib.util.spec_from_file_location(name, scripts / filename)
            result = importlib.util.module_from_spec(item); item.loader.exec_module(result)
            return result
        installer = load('source_install', 'production-source-install.py')
        importer = load('bundle_import', 'production-source-bundle-import.py')
        initializer = load('baseline_init', 'production-source-baseline-init.py')
        with tempfile.TemporaryDirectory() as temp:
            parent = pathlib.Path(temp)
            root, source, lock = (parent / name for name in ('live', 'source', 'lock'))
            root.mkdir(); lock.mkdir(mode=0o700)
            def git(where, *args):
                command = ['/usr/bin/git', '-C', str(where), *args]
                return subprocess.check_output(command, stderr=subprocess.DEVNULL).decode().strip()
            git(root, 'init', '-q')
            for name, value in (('user.name', 'Fixture'), ('user.email', 'fixture@example.invalid')):
                git(root, 'config', name, value)
            live_file = root / 'backend/src/file'
            live_file.parent.mkdir(parents=True); live_file.write_text('old')
            git(root, 'add', '.'); git(root, 'commit', '-qm', 'old')
            old = git(root, 'rev-parse', 'HEAD')
            subprocess.run(['/usr/bin/git', 'clone', '--no-hardlinks', '-q', str(root), str(source)], check=True, stderr=subprocess.DEVNULL)
            git(source, 'config', 'user.name', 'Fixture'); git(source, 'config', 'user.email', 'fixture@example.invalid')
            (source / 'backend/src/file').write_text('new'); git(source, 'commit', '-qam', 'new')
            new = git(source, 'rev-parse', 'HEAD'); ref = 'refs/heads/fixture'
            git(source, 'update-ref', ref, new)
            bundle = lock / 'observed-source.bundle'
            git(source, 'bundle', 'create', str(bundle), ref, '^' + old); bundle.chmod(0o600)
            live_file.write_text('new')
            git(root, 'config', '--remove-section', 'user')
            pending = lock / 'operation.pending'; pending.write_text('fixture'); pending.chmod(0o600)
            fd = os.open(lock / 'writer.lock', os.O_CREAT | os.O_RDWR, 0o600); self.addCleanup(os.close, fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            def guard():
                self.assertTrue(pending.exists())
                self.assertIn('FLOCK', pathlib.Path('/proc/self/fdinfo/' + str(fd)).read_text())
            def verify(live, commit, tree):
                expected = subprocess.check_output(['/usr/bin/git', '-C', str(live), 'show', commit + ':backend/src/file'])
                if (tree / 'file').read_bytes() != expected: raise ValueError('live mismatch')
            verifier = SimpleNamespace(_locked_production=guard, trusted_git=lambda: pathlib.Path('/usr/bin/git'), assert_staged_backend_matches=verify)
            digest = hashlib.sha256(bundle.read_bytes()).hexdigest(); original = importer.import_bundle
            def import_fixture(live, data, owner): return original(live, data, digest, owner)
            def interrupted(*args, **kwargs): raise ValueError('interrupted after ref')
            with mock.patch.multiple(importer, COMMIT=new, BUNDLE_REF=ref, DEST_REF='refs/getprio/fixture', import_bundle=import_fixture):
                with mock.patch.object(initializer, 'initialize', side_effect=interrupted):
                    with self.assertRaisesRegex(ValueError, 'interrupted'): installer.install(root, lock, bundle, verifier, importer, initializer, os.getuid())
                self.assertEqual(git(root, 'rev-parse', 'refs/getprio/fixture'), new)
                self.assertFalse((lock / 'production-source-baseline.json').exists())
                (root / 'backend/src/file').write_text('mismatch')
                with self.assertRaisesRegex(ValueError, 'live mismatch'): module.recover(root, lock, verifier, importer, initializer, installer, os.getuid())
                self.assertFalse((lock / 'production-source-baseline.json').exists())
                (root / 'backend/src/file').write_text('new')
                self.assertEqual(module.recover(root, lock, verifier, importer, initializer, installer, os.getuid()), 'verified')
                self.assertEqual(module.recover(root, lock, verifier, importer, initializer, installer, os.getuid()), 'verified')
            self.assertEqual(git(root, 'rev-parse', 'HEAD'), old); self.assertTrue(pending.exists())


if __name__ == '__main__': unittest.main()

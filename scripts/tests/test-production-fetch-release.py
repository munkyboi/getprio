import hashlib
import importlib.util
import os
import pathlib
import subprocess
import tempfile
import unittest

FILE = pathlib.Path(__file__).resolve().parents[1] / 'production-fetch-release.py'
spec = importlib.util.spec_from_file_location('fetch_release', FILE)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class FetchTests(unittest.TestCase):
    def test_framed_bundle_preserves_static_bytes_and_rejects_tamper(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY)
            try:
                read, write = os.pipe(); os.write(write, b'bundlearchive'); os.close(write)
                module.receive(read, parent, 'input', 6, hashlib.sha256(b'bundle').hexdigest())
                self.assertEqual(os.read(read, 32), b'archive'); os.close(read)
                read, write = os.pipe(); os.write(write, b'bad'); os.close(write)
                with self.assertRaisesRegex(ValueError, 'mismatch'): module.receive(read, parent, 'bad', 3, '0' * 64)
                os.close(read); self.assertTrue((pathlib.Path(tmp) / 'bad').exists())
            finally: os.close(parent)

    def test_oversized_git_output_is_bounded(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp); git = root / 'git'; bundle = root / 'bundle'; bundle.write_bytes(b'fixture')
            git.write_text('#!/bin/sh\nprintf \u0027%070000d\u0027 0\n'); git.chmod(0o700)
            with self.assertRaisesRegex(ValueError, 'response too large'):
                module.fetch(root, bundle, '0' * 40, str(git))

    def test_git_bundle_updates_only_target_ref(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp); source = root / 'source'; destination = root / 'destination'; source.mkdir(); destination.mkdir()
            def git(where, *args): return subprocess.check_output(['/usr/bin/git', '-C', str(where), *args], stderr=subprocess.DEVNULL).decode().strip()
            for item in (source, destination):
                git(item, 'init', '-q'); git(item, 'config', 'user.name', 'Fixture'); git(item, 'config', 'user.email', 'fixture@example.invalid')
                (item / 'file').write_text('old'); git(item, 'add', 'file'); git(item, 'commit', '-qm', 'old')
            old = git(destination, 'rev-parse', 'HEAD'); git(destination, 'update-ref', 'refs/remotes/origin/main', old)
            (source / 'file').write_text('new'); git(source, 'commit', '-qam', 'new'); target = git(source, 'rev-parse', 'HEAD')
            git(source, 'update-ref', 'refs/heads/getprio-release', target)
            bundle = root / 'bundle'; git(source, 'bundle', 'create', str(bundle), 'refs/heads/getprio-release')
            with self.assertRaisesRegex(ValueError, 'target mismatch'): module.fetch(destination, bundle, '0' * 40)
            self.assertEqual(git(destination, 'rev-parse', 'refs/remotes/origin/main'), old)
            module.fetch(destination, bundle, target)
            self.assertEqual(git(destination, 'rev-parse', 'refs/remotes/origin/main'), target)
            self.assertEqual(git(destination, 'rev-parse', 'HEAD'), old)
            git(destination, 'update-ref', 'refs/remotes/origin/main', old)
            import shlex
            wrapper = root / 'git-wrapper'
            wrapper.write_text('#!/bin/sh\ncase " $* " in *" update-ref "*) /usr/bin/git -C ' + shlex.quote(str(destination)) + ' update-ref refs/remotes/origin/main ' + target + ';; esac\nexec /usr/bin/git "$@"\n')
            wrapper.chmod(0o700)
            with self.assertRaisesRegex(ValueError, 'Git operation unavailable'): module.fetch(destination, bundle, target, str(wrapper))
            self.assertEqual(git(destination, 'rev-parse', 'refs/remotes/origin/main'), target)
            git(destination, 'update-ref', 'refs/heads/trap', old)
            git(destination, 'symbolic-ref', 'refs/remotes/origin/main', 'refs/heads/trap')
            with self.assertRaisesRegex(ValueError, 'symbolic target ref unavailable'): module.fetch(destination, bundle, target)
            self.assertEqual(git(destination, 'rev-parse', 'refs/heads/trap'), old)
            self.assertEqual(git(destination, 'symbolic-ref', 'refs/remotes/origin/main'), 'refs/heads/trap')


if __name__ == '__main__': unittest.main()

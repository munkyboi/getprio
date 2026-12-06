import importlib.util
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

MODULE = pathlib.Path(__file__).resolve().parents[1] / 'production-stage-verifier.py'
spec = importlib.util.spec_from_file_location('constrained_release', MODULE)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ChangedDependencyIntegration(unittest.TestCase):
    def test_untrusted_git_entry_is_rejected(self):
        with mock.patch.object(release.os, 'lstat', return_value=mock.Mock(st_uid=99, st_mode=0o100755)):
            with self.assertRaisesRegex(ValueError, 'unsafe system Git entry'):
                release.trusted_git()

    def test_real_git_history_and_rename_refuse_dependency_changes(self):
        with tempfile.TemporaryDirectory(prefix='getprio-release-git-') as directory:
            root = pathlib.Path(directory)
            def git(*args):
                return subprocess.check_output(['/usr/bin/git', '-C', str(root), *args], stderr=subprocess.DEVNULL, text=True).strip()
            git('init', '-q')
            git('config', 'user.email', 'fixture@example.invalid')
            git('config', 'user.name', 'Fixture')
            (root / 'package.json').write_text('{}')
            (root / 'app.js').write_text('v1')
            git('add', '.')
            git('commit', '-qm', 'base')
            base = git('rev-parse', 'HEAD')
            (root / 'app.js').write_text('v2')
            git('add', '.')
            git('commit', '-qm', 'app')
            app = git('rev-parse', 'HEAD')
            release.assert_dependency_manifests_unchanged(root, base, app)
            git('config', 'remote.fixture.promisor', 'true')
            git('config', 'remote.fixture.url', 'file:///nonexistent-getprio-fixture')
            blob = git('rev-parse', app + ':app.js')
            object_file = root / '.git' / 'objects' / blob[:2] / blob[2:]
            object_file.unlink()
            with self.assertRaisesRegex(ValueError, 'partial or unverified'):
                release.assert_dependency_manifests_unchanged(root, base, app)
            self.assertFalse(object_file.exists())
            git('config', '--unset', 'remote.fixture.promisor')
            git('hash-object', '-w', 'app.js')
            (root / 'service').mkdir()
            (root / 'package.json').rename(root / 'service' / 'package.json')
            git('add', '-A')
            git('commit', '-qm', 'move manifest')
            moved = git('rev-parse', 'HEAD')
            with self.assertRaisesRegex(ValueError, 'dependency manifests changed'):
                release.assert_dependency_manifests_unchanged(root, app, moved)
            tree = git('rev-parse', base + '^{tree}')
            with self.assertRaisesRegex(ValueError, 'commit objects required'):
                release.git_changed_paths(root, tree, moved)
            with self.assertRaisesRegex(ValueError, 'full lowercase'):
                release.git_changed_paths(root, 'HEAD', moved)
            self.assertEqual(git('status', '--porcelain'), '')
            git('update-index', '--add', '--cacheinfo', '160000,' + app + ',external')
            git('commit', '-qm', 'gitlink')
            gitlink = git('rev-parse', 'HEAD')
            with self.assertRaisesRegex(ValueError, 'gitlinks unsupported'):
                release.assert_dependency_manifests_unchanged(root, moved, gitlink)
            for name in ('pnpm-workspace.yaml', '.pnp.cjs', '.yarn/plugins/plugin.cjs', 'bunfig.toml', '.gitmodules'):
                self.assertTrue(release.dependency_control(name), name)


    def test_staged_backend_matches_git_bytes_and_rejects_drift(self):
        with tempfile.TemporaryDirectory(prefix='getprio-source-git-') as directory:
            root = pathlib.Path(directory) / 'repo'
            root.mkdir()
            stage = pathlib.Path(directory).resolve() / 'stage'
            stage.mkdir()
            def git(*args):
                return subprocess.check_output(['/usr/bin/git', '-C', str(root), *args], stderr=subprocess.DEVNULL, text=True).strip()
            git('init', '-q')
            git('config', 'user.email', 'fixture@example.invalid')
            git('config', 'user.name', 'Fixture')
            source = root / 'backend' / 'src'
            source.mkdir(parents=True)
            (source / 'app.js').write_text('original')
            git('add', '.')
            git('commit', '-qm', 'source')
            commit = git('rev-parse', 'HEAD')
            target = stage / 'app.js'
            target.write_text('original')
            target.chmod(0o644)
            release.assert_staged_backend_matches(root, commit, stage)
            def unreadable(_path, *, followlinks, onerror):
                onerror(PermissionError('synthetic unreadable directory'))
                yield  # pragma: no cover
            with mock.patch.object(release.os, 'walk', side_effect=unreadable):
                with self.assertRaises(PermissionError):
                    release.assert_staged_backend_matches(root, commit, stage)
            alias = pathlib.Path(directory).resolve() / 'alias'
            alias.symlink_to(stage, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, 'alias refused'):
                release.assert_staged_backend_matches(root, commit, alias)
            alias.unlink()
            ancestor_alias = pathlib.Path(directory).resolve() / 'parent-alias'
            ancestor_alias.symlink_to(stage.parent, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, 'alias refused'):
                release.assert_staged_backend_matches(root, commit, ancestor_alias / 'stage')
            ancestor_alias.unlink()
            stage.chmod(0o777)
            with self.assertRaisesRegex(ValueError, 'unsafe staged'):
                release.assert_staged_backend_matches(root, commit, stage)
            stage.chmod(0o755)
            stage.parent.chmod(0o777)
            try:
                with self.assertRaisesRegex(ValueError, 'unsafe staged ancestor'):
                    release.assert_staged_backend_matches(root, commit, stage)
            finally:
                stage.parent.chmod(0o700)
            target.write_text('tampered')
            with self.assertRaisesRegex(ValueError, 'does not match'):
                release.assert_staged_backend_matches(root, commit, stage)
            target.write_text('original')
            target.chmod(0o600)
            with self.assertRaisesRegex(ValueError, 'does not match'):
                release.assert_staged_backend_matches(root, commit, stage)
            target.chmod(0o644)
            (stage / 'extra').write_text('extra')
            with self.assertRaisesRegex(ValueError, 'unexpected'):
                release.assert_staged_backend_matches(root, commit, stage)
            (stage / 'extra').unlink()
            target.unlink()
            with self.assertRaisesRegex(ValueError, 'incomplete'):
                release.assert_staged_backend_matches(root, commit, stage)


if __name__ == '__main__':
    unittest.main()

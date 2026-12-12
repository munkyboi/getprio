import importlib.util
import io
import json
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
    def test_verify_live_checks_target_only_under_lock(self):
        request = {'id': 'a' * 24, 'old': 'b' * 40, 'new': 'c' * 40}
        with mock.patch.object(release.sys, 'argv', ['verifier', '--verify-live']), \
             mock.patch.object(release.sys, 'stdin', io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))), \
             mock.patch.object(release, '_locked_production') as lock, \
             mock.patch.object(release, 'assert_staged_backend_matches') as backend, \
             mock.patch.object(release, 'assert_staged_schema_matches') as schema, \
             mock.patch('builtins.print'):
            release.main()
        lock.assert_called_once()
        backend.assert_called_once_with(pathlib.Path('/var/www/getprio'), request['new'], pathlib.Path('/var/www/getprio/backend/src'))
        schema.assert_not_called()

    def test_live_source_mismatch_stops_candidate_and_schema(self):
        request = {'id': 'a' * 24, 'old': 'b' * 40, 'new': 'c' * 40}
        with mock.patch.object(release.sys, 'stdin', io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))), \
             mock.patch.object(release, '_locked_production'), \
             mock.patch.object(release, 'assert_dependency_manifests_unchanged'), \
             mock.patch.object(release, 'assert_staged_backend_matches', side_effect=ValueError('live mismatch')) as backend, \
             mock.patch.object(release, 'assert_staged_schema_matches') as schema:
            with self.assertRaisesRegex(ValueError, 'live mismatch'):
                release.main()
        backend.assert_called_once_with(pathlib.Path('/var/www/getprio'), request['old'], pathlib.Path('/var/www/getprio/backend/src'))
        schema.assert_not_called()

    def test_refuses_changed_startup_and_environment_loaders(self):
        for name in release.LOADER_PATHS:
            with self.subTest(path=name), mock.patch.object(release, 'git_changed_paths', return_value=[name]):
                with self.assertRaisesRegex(ValueError, 'startup or environment loader changed'):
                    release.assert_dependency_manifests_unchanged('/unused', 'a' * 40, 'b' * 40)
        with mock.patch.object(release, 'git_changed_paths', return_value=['backend/src/routes/example.js']):
            release.assert_dependency_manifests_unchanged('/unused', 'a' * 40, 'b' * 40)

    def test_cli_checks_lock_then_dependency_and_fixed_stage(self):
        request = {'id': 'a' * 24, 'old': 'b' * 40, 'new': 'c' * 40}
        events = []
        with mock.patch.object(release.sys, 'stdin', io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))), \
             mock.patch.object(release, '_locked_production', side_effect=lambda: events.append('lock')), \
             mock.patch.object(release, 'assert_dependency_manifests_unchanged', side_effect=lambda *args: events.append('deps')), \
             mock.patch.object(release, 'assert_staged_backend_matches', side_effect=lambda *args: events.append(('stage', args[2]))), \
             mock.patch.object(release, 'assert_staged_schema_matches', side_effect=lambda *args: events.append(('schema', args[2]))), \
             mock.patch('builtins.print') as output:
            release.main()
        self.assertEqual(events, ['lock', 'deps', ('stage', pathlib.Path('/var/www/getprio/backend/src')), ('stage', pathlib.Path('/var/www/getprio/backend/.release-stage.' + 'a' * 24)), ('schema', pathlib.Path('/var/www/getprio/backend/.release-schema.' + 'a' * 24))])
        output.assert_called_once_with('verified')

    def test_schema_stage_refuses_modified_migration_and_missing_script(self):
        with tempfile.TemporaryDirectory(prefix='getprio-schema-stage-') as directory:
            root = pathlib.Path(directory).resolve() / 'repo'
            root.mkdir()
            def git(*args):
                return subprocess.check_output(['/usr/bin/git', '-C', str(root), *args], stderr=subprocess.DEVNULL, text=True).strip()
            git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Fixture')
            names = ('scripts/production-schema-check.cjs', 'scripts/production-deploy-preflight.cjs', 'database/migrations/001.sql')
            for name in names:
                file = root / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_text('fixture\n')
            git('add', '.'); git('commit', '-qm', 'fixture'); commit = git('rev-parse', 'HEAD')
            stage = pathlib.Path(directory).resolve() / 'stage'; stage.mkdir()
            for name in names:
                file = stage / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_text('fixture\n')
            release.assert_staged_schema_matches(root, commit, stage)
            (stage / names[-1]).write_text('tampered\n')
            with self.assertRaisesRegex(ValueError, 'does not match'): release.assert_staged_schema_matches(root, commit, stage)
            (stage / names[-1]).write_text('fixture\n'); (stage / names[0]).unlink()
            with self.assertRaisesRegex(ValueError, 'incomplete'): release.assert_staged_schema_matches(root, commit, stage)

    def test_cli_rejects_invalid_request_before_lock(self):
        for raw in (b'{"id":"../../outside","old":"b","new":"c"}',
                    b'{"id":"a","id":"b","old":"c","new":"d"}', b'{' + b'x' * 1025):
            with self.subTest(raw=raw), mock.patch.object(release.sys, 'stdin', io.TextIOWrapper(io.BytesIO(raw))), \
                 mock.patch.object(release, '_locked_production') as guard:
                with self.assertRaises(ValueError): release.main()
                guard.assert_not_called()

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

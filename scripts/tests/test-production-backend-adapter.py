import importlib.util
import io
import pathlib
import tempfile
import unittest
from unittest import mock

path = pathlib.Path(__file__).resolve().parents[1] / 'production-backend-adapter.py'
spec = importlib.util.spec_from_file_location('backend_adapter', path)
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class Runtime:
    def __init__(self, fail_candidate=False):
        self.stopped = False
        self.fail_candidate = fail_candidate
        self.revision = '1' * 40

    def snapshot_digest(self): return 'a' * 64
    def current_revision(self): return self.revision
    def capture_ready_revision(self): return self.current_revision()
    def stop_and_verify(self): self.stopped = True
    def start_and_verify(self, revision):
        if not self.stopped: raise AssertionError('start without stop')
        self.stopped = False
        self.revision = revision
    def ready(self, which): return not (which == '2' * 40 and self.fail_candidate)


class BackendAdapter(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='getprio-backend-fixture-')
        self.root = pathlib.Path(self.temp.name).resolve()
        self.backend = self.root / 'backend'
        self.backend.mkdir()
        self.source = self.backend / 'src'
        self.source.mkdir()
        (self.source / 'app.js').write_text('old source')
        self.candidate = self.backend / '.candidate'
        self.candidate.mkdir()
        (self.candidate / 'app.js').write_text('new source')
        self.state = self.backend / '.release-state'
        (self.backend / '.env.local').write_text('GOOGLE_CLIENT_SECRET=synthetic\n')
        (self.backend / '.env.local').chmod(0o600)
        self.runtime = Runtime()

    def tearDown(self): self.temp.cleanup()
    def validate(self, root): self.assertEqual(root, self.root)
    def prepare(self): return adapter.prepare_fixture(self.root, self.candidate, self.state, self.runtime, target='2' * 40, validate_fixture=self.validate)
    def apply(self, anchor): return adapter.apply_fixture(self.root, self.state, anchor, self.runtime, validate_fixture=self.validate)

    def test_success_preserves_config_and_retains_before_image(self):
        anchor = self.prepare()
        self.assertEqual(self.apply(anchor), 'released')
        self.assertEqual((self.source / 'app.js').read_text(), 'new source')
        self.assertEqual((self.state / 'old-src/app.js').read_text(), 'old source')
        self.assertEqual((self.backend / '.env.local').read_text(), 'GOOGLE_CLIENT_SECRET=synthetic\n')
        self.assertEqual(self.runtime.revision, '2' * 40)

    def test_missing_original_revision_refused_before_state_or_stop(self):
        self.runtime.current_revision = mock.Mock(side_effect=RuntimeError('existing PM2 revision unavailable'))
        with self.assertRaisesRegex(RuntimeError, 'revision unavailable'): self.prepare()
        self.assertFalse(self.state.exists())
        self.assertFalse(self.runtime.stopped)

    def test_unhealthy_original_revision_refused_before_state_or_stop(self):
        self.runtime.capture_ready_revision = mock.Mock(side_effect=RuntimeError('current PM2 revision not verified by health'))
        with self.assertRaisesRegex(RuntimeError, 'not verified by health'): self.prepare()
        self.assertFalse(self.state.exists())
        self.assertFalse(self.runtime.stopped)

    def test_unchanged_source_can_advance_revision_with_before_image(self):
        (self.candidate / 'app.js').write_text('old source')
        anchor = self.prepare()
        self.assertEqual(self.apply(anchor), 'released')
        self.assertEqual((self.source / 'app.js').read_text(), 'old source')
        self.assertEqual((self.state / 'old-src/app.js').read_text(), 'old source')
        self.assertEqual(self.runtime.revision, '2' * 40)

    def test_unchanged_source_readiness_failure_restores_revision(self):
        (self.candidate / 'app.js').write_text('old source')
        self.runtime.fail_candidate = True
        anchor = self.prepare()
        self.assertEqual(self.apply(anchor), 'recovered')
        self.assertEqual((self.source / 'app.js').read_text(), 'old source')
        self.assertEqual(self.runtime.revision, '1' * 40)

    def test_unchanged_source_interrupted_swap_retains_anchored_state(self):
        (self.candidate / 'app.js').write_text('old source')
        anchor = self.prepare()
        real_move = adapter._move
        calls = []
        def interrupt_second(*args, **kwargs):
            calls.append(args)
            if len(calls) == 2: raise OSError('synthetic interruption')
            return real_move(*args, **kwargs)
        with mock.patch.object(adapter, '_move', side_effect=interrupt_second):
            with self.assertRaisesRegex(OSError, 'interruption'): self.apply(anchor)
        self.assertTrue((self.state / 'phase-swap-intent').exists())
        self.assertEqual((self.state / 'old-src/app.js').read_text(), 'old source')
        self.assertFalse(self.source.exists())
        self.assertFalse((self.state / 'phase-complete').exists())
        self.assertTrue(self.runtime.stopped)

    def test_unchanged_source_restart_uncertainty_retains_both_trees(self):
        (self.candidate / 'app.js').write_text('old source')
        anchor = self.prepare()
        self.runtime.start_and_verify = mock.Mock(side_effect=TimeoutError('synthetic unknown restart'))
        with self.assertRaisesRegex(TimeoutError, 'unknown restart'): self.apply(anchor)
        self.assertTrue((self.state / 'phase-start-intent').exists())
        self.assertEqual((self.state / 'old-src/app.js').read_text(), 'old source')
        self.assertEqual((self.source / 'app.js').read_text(), 'old source')
        self.assertFalse((self.state / 'phase-complete').exists())

    def test_known_readiness_failure_restores_old_source(self):
        self.runtime.fail_candidate = True
        anchor = self.prepare()
        self.assertEqual(self.apply(anchor), 'recovered')
        self.assertEqual((self.source / 'app.js').read_text(), 'old source')
        self.assertEqual((self.state / 'failed-src/app.js').read_text(), 'new source')
        self.assertFalse(self.runtime.stopped)
        self.assertEqual(self.runtime.revision, '1' * 40)

    def test_drift_refuses_before_runtime_stop(self):
        anchor = self.prepare()
        (self.backend / '.env.local').write_text('foreign')
        with self.assertRaisesRegex(ValueError, 'drift'): self.apply(anchor)
        self.assertFalse(self.runtime.stopped)
        self.assertEqual((self.source / 'app.js').read_text(), 'old source')

    def test_post_restart_environment_drift_retains_uncertain_state(self):
        anchor = self.prepare()
        original_start = self.runtime.start_and_verify
        def start_with_drift(revision):
            original_start(revision)
            self.runtime.snapshot_digest = lambda: 'b' * 64
        self.runtime.start_and_verify = start_with_drift
        with self.assertRaisesRegex(RuntimeError, 'post-restart configuration changed'):
            self.apply(anchor)
        self.assertTrue((self.state / 'old-src/app.js').exists())
        self.assertFalse((self.state / 'complete').exists())

    def test_symlinked_backend_refused(self):
        self.backend.rename(self.root / 'elsewhere')
        self.backend.symlink_to(self.root / 'elsewhere', target_is_directory=True)
        with self.assertRaisesRegex(ValueError, 'unsafe backend'): self.prepare()

    def test_writable_candidate_entry_refused_before_prepare(self):
        (self.candidate / 'app.js').chmod(0o666)
        with self.assertRaisesRegex(ValueError, 'unsafe source tree'): self.prepare()
        self.assertFalse(self.state.exists())

    def test_writable_candidate_drift_refused_before_stop(self):
        anchor = self.prepare()
        (self.candidate / 'app.js').chmod(0o666)
        with self.assertRaisesRegex(ValueError, 'unsafe source tree'): self.apply(anchor)
        self.assertFalse(self.runtime.stopped)

    def test_anchored_move_rejects_state_symlink_and_path_escape(self):
        self.prepare()
        self.state.rename(self.backend / '.saved-state')
        self.state.symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(OSError):
            adapter._move(self.state, 'src', 'old-src', target_state=True)
        self.assertEqual((self.source / 'app.js').read_text(), 'old source')
        self.assertFalse((self.root / 'old-src').exists())
        with self.assertRaisesRegex(ValueError, 'unsafe fixture state'):
            adapter._move(self.backend / '.saved-state', '../outside', 'src')

    def test_unreadable_directory_refused_before_prepare(self):
        real_walk = adapter.os.walk
        def unreadable(path, *, followlinks, onerror):
            if pathlib.Path(path) == self.candidate:
                onerror(PermissionError('synthetic unreadable directory'))
            yield from real_walk(path, followlinks=followlinks, onerror=onerror)
        with mock.patch.object(adapter.os, 'walk', side_effect=unreadable):
            with self.assertRaises(PermissionError): self.prepare()
        self.assertFalse(self.state.exists())

    def test_cli_refuses_invalid_paths_and_duplicate_fields_before_guard(self):
        for raw in (b'{"operation":"prepare","state":"/tmp/foreign"}',
                    b'{"operation":"prepare","operation":"apply","state":"/tmp/foreign"}',
                    b'{"operation":"prepare","state":"/var/www/getprio/backend/.release-state.aaaaaaaaaaaaaaaaaaaaaa../outside"}',
                    b'{"operation":"prepare","state":"/var/www/getprio/backend/.release-state.AAAAAAAAAAAAAAAAAAAAAAAA"}'):
            with self.subTest(raw=raw), mock.patch.object(adapter.sys, 'stdin', io.TextIOWrapper(io.BytesIO(raw))), \
                 mock.patch.object(adapter, '_production_guard') as guard:
                with self.assertRaises(ValueError): adapter.main()
                guard.assert_not_called()

    def test_cli_reconstructs_fixed_state_from_valid_identifier(self):
        raw = b'{"operation":"prepare","state":"/var/www/getprio/backend/.release-state.0123456789abcdef01234567","target":"2222222222222222222222222222222222222222"}'
        with mock.patch.object(adapter.sys, 'stdin', io.TextIOWrapper(io.BytesIO(raw))):
            operation, state, ident, anchor, target = adapter._read_request()
        self.assertEqual((operation, ident, anchor, target), ('prepare', '0123456789abcdef01234567', None, '2' * 40))
        self.assertEqual(state, pathlib.Path('/var/www/getprio/backend/.release-state.' + ident))

    def test_cli_dispatches_fixed_prepare_without_secrets_in_response(self):
        raw = b'{"operation":"prepare","state":"/var/www/getprio/backend/.release-state.aaaaaaaaaaaaaaaaaaaaaaaa","target":"2222222222222222222222222222222222222222"}'
        module = mock.Mock()
        with mock.patch.object(adapter.sys, 'stdin', io.TextIOWrapper(io.BytesIO(raw))), \
             mock.patch.object(adapter, '_production_guard', return_value=(module, 5)), \
             mock.patch.object(adapter, 'prepare_fixture', return_value='a' * 64) as prepare, \
             mock.patch('builtins.print') as output:
            adapter.main()
        self.assertEqual(prepare.call_args.args[1], pathlib.Path('/var/www/getprio/backend/.release-stage.' + 'a' * 24))
        output.assert_called_once_with('a' * 64)


if __name__ == '__main__':
    unittest.main()

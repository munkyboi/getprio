import hashlib
import importlib.util
import os
import pathlib
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + '.py'))
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module
recovery = load('production-baseline-recovery')
bootstrap = load('production-baseline-bootstrap')


class RecoveryTests(unittest.TestCase):
    def test_bootstrap_pin_matches_repository_source(self):
        self.assertEqual(hashlib.sha256((ROOT / 'production-baseline-bootstrap.py').read_bytes()).hexdigest(), recovery.BOOTSTRAP_SHA)

    def test_specific_marker_required_and_failure_retains_pending(self):
        with tempfile.TemporaryDirectory() as raw:
            directory = pathlib.Path(raw); generic = directory / 'operation.pending'; generic.write_bytes(recovery.GENERIC); generic.chmod(0o600)
            original = bootstrap.marker_state
            def state(fd, name, expected): return original(fd, name, expected, os.geteuid())
            source = mock.Mock(); source.with_pending_lock.side_effect = lambda _path, action: action(9)
            with mock.patch.object(recovery, 'LOCK', directory), mock.patch.object(bootstrap, 'marker_state', side_effect=state):
                with self.assertRaises(FileNotFoundError): recovery.recover(bootstrap, b'fixture', source)
                self.assertTrue(generic.exists())
                marker = directory / bootstrap.MARKER_NAME; marker.write_bytes(bootstrap.MARKER_BYTES); marker.chmod(0o600)
                with mock.patch.object(bootstrap, 'run', side_effect=ValueError('fixture failure')):
                    with self.assertRaisesRegex(ValueError, 'fixture failure'): recovery.recover(bootstrap, b'fixture', source)
                self.assertTrue(generic.exists()); self.assertTrue(marker.exists())
                with mock.patch.object(bootstrap, 'run', side_effect=lambda *_args, **_kwargs: marker.unlink()):
                    recovery.recover(bootstrap, b'fixture', source)
                self.assertFalse(generic.exists()); self.assertFalse(marker.exists())


if __name__ == '__main__': unittest.main()

import importlib.util
import json
import pathlib
import tempfile
import types
import unittest
from unittest import mock

path = pathlib.Path(__file__).resolve().parents[1] / 'production-release-pm2.py'
spec = importlib.util.spec_from_file_location('release_pm2', path)
pm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pm)


class SharedLock(unittest.TestCase):
    def check(self, fdinfo):
        info = types.SimpleNamespace(st_mode=0o100600, st_uid=0, st_nlink=1, st_dev=12, st_ino=42)
        with mock.patch.object(pm.os, 'geteuid', return_value=0), \
             mock.patch.object(pm.os, 'fstat', return_value=info), \
             mock.patch.object(pm.os, 'lstat', return_value=info), \
             mock.patch('builtins.open', mock.mock_open(read_data=fdinfo)):
            pm.verify_inherited_lock(9)

    def test_matching_exclusive_flock_accepted(self):
        self.check('lock: 1: FLOCK ADVISORY WRITE 123 08:01:42 0 EOF\n')

    def test_unlocked_or_shared_descriptor_refused(self):
        for data in ('', 'lock: 1: FLOCK ADVISORY READ 123 08:01:42 0 EOF\n',
                     'lock: 1: FLOCK ADVISORY WRITE 123 08:01:43 0 EOF\n'):
            with self.subTest(data=data), self.assertRaisesRegex(ValueError, 'exclusive inherited flock'):
                self.check(data)

    def test_stop_timeout_is_not_marked_stopped(self):
        adapter = object.__new__(pm.ProductionPM2)
        adapter.fd, adapter.pm2, adapter.stopped = 9, '/fixture/pm2', False
        with mock.patch.object(adapter, '_lock'), \
             mock.patch.object(pm.base, 'verify_pm2', return_value=({}, 123)), \
             mock.patch.object(pm.base, 'run_pm2', side_effect=TimeoutError('unknown RPC')):
            with self.assertRaises(TimeoutError): adapter.stop_and_verify()
        self.assertFalse(adapter.stopped)

    def test_snapshot_matches_across_stop_and_rejects_drift(self):
        adapter = object.__new__(pm.ProductionPM2)
        adapter.fd, adapter.pm2 = 9, '/fixture/pm2'
        root = pathlib.Path('/tmp').resolve()
        meta = {'pm_cwd': str(root), 'pm_exec_path': pm.EXECUTABLE,
                'args': pm.ARGUMENTS, 'status': 'online', 'env': {'SECRET': 'synthetic', 'DEPLOY_SHA': '1' * 40, 'metadata': {'count': 1}}}
        row = {'name': 'getprio-api', 'pid': 123, 'pm2_env': meta}
        def run(*args, **kwargs):
            return types.SimpleNamespace(stdout=json.dumps([row]).encode())
        with mock.patch.object(adapter, '_lock'), mock.patch.object(pm.base, 'PRODUCTION_ROOT', root), mock.patch.object(pm.base, 'pm2_command', return_value=['pm2']), \
             mock.patch.object(pm.base, 'pm2_environment', return_value={}), mock.patch.object(pm.subprocess, 'run', side_effect=run):
            online = adapter.snapshot_digest()
            meta['status'], row['pid'] = 'stopped', 0
            self.assertEqual(adapter.snapshot_digest(), online)
            meta['env']['SECRET'] = 'changed'
            self.assertNotEqual(adapter.snapshot_digest(), online)
            row['pid'] = 123
            with self.assertRaisesRegex(RuntimeError, 'identity or state'): adapter.snapshot_digest()

    def test_ready_accepts_exact_revision_only(self):
        adapter = object.__new__(pm.ProductionPM2)
        adapter.fd, adapter.pm2, adapter.stopped, adapter.pid = 9, '/fixture/pm2', False, 123
        with mock.patch.object(adapter, '_lock'), mock.patch.object(pm.base, 'verify_pm2', return_value=({}, 123)), \
             mock.patch.object(pm.base, 'validate_listener'), mock.patch.object(pm.base, 'healthy', return_value=True):
            with mock.patch.object(adapter, 'current_revision', return_value='1' * 40):
                self.assertTrue(adapter.ready('1' * 40))
                with self.assertRaises(ValueError): adapter.ready('candidate')

    def test_existing_revision_requires_matching_live_health(self):
        adapter = object.__new__(pm.ProductionPM2)
        adapter.fd, adapter.pm2 = 9, '/fixture/pm2'
        with mock.patch.object(adapter, 'inherited_environment', return_value={'PM2_HOME': str(pm.base.PRODUCTION_PM2_HOME)}), \
             mock.patch.object(adapter, 'current_revision', return_value='1' * 40), \
             mock.patch.object(pm.base, 'verify_pm2', return_value=({}, 123)), \
             mock.patch.object(pm.base, 'validate_listener'), \
             mock.patch.object(pm.base, 'healthy', return_value=False) as healthy:
            with self.assertRaisesRegex(RuntimeError, 'not verified by health'): adapter.capture_ready_revision()
            self.assertEqual(healthy.call_args.kwargs['expected_sha'], '1' * 40)

    def test_unsafe_restart_environment_is_rejected_before_health(self):
        adapter = object.__new__(pm.ProductionPM2)
        for environment in ({}, {'PM2_HOME': str(pm.base.PRODUCTION_PM2_HOME), 'NODE_OPTIONS': 'synthetic'}):
            with self.subTest(environment=environment), mock.patch.object(adapter, 'inherited_environment', return_value=environment), \
                 mock.patch.object(pm.base, 'verify_pm2') as verify:
                with self.assertRaisesRegex(RuntimeError, 'unsafe PM2 environment'): adapter.capture_ready_revision()
                verify.assert_not_called()

    def test_restart_waits_for_listener_but_rejects_identity_error(self):
        adapter = object.__new__(pm.ProductionPM2)
        adapter.fd, adapter.pm2, adapter.stopped, adapter.pid = 9, '/fixture/pm2', True, None
        with mock.patch.object(adapter, '_lock'), mock.patch.object(adapter, 'inherited_environment', return_value={'DEPLOY_SHA': '1' * 40}), \
             mock.patch.object(pm.base, 'pm2_command', return_value=['pm2']), \
             mock.patch.object(pm.subprocess, 'run', return_value=types.SimpleNamespace(returncode=0)), \
             mock.patch.object(pm.base, 'verify_pm2', return_value=({}, 123)), \
             mock.patch.object(pm.base, 'validate_listener', side_effect=[RuntimeError('health listener unavailable'), None]) as listener, \
             mock.patch.object(pm.time, 'sleep'):
            adapter.start_and_verify('2' * 40)
            self.assertEqual(listener.call_count, 2)
            self.assertFalse(adapter.stopped)
            self.assertEqual(adapter.pid, 123)
        adapter.stopped = True
        with mock.patch.object(adapter, '_lock'), mock.patch.object(adapter, 'inherited_environment', return_value={'DEPLOY_SHA': '1' * 40}), \
             mock.patch.object(pm.base, 'pm2_command', return_value=['pm2']), \
             mock.patch.object(pm.subprocess, 'run', return_value=types.SimpleNamespace(returncode=0)), \
             mock.patch.object(pm.base, 'verify_pm2', return_value=({}, 123)), \
             mock.patch.object(pm.base, 'validate_listener', side_effect=RuntimeError('health listener is not owned by PM2 API')) as listener:
            with self.assertRaisesRegex(RuntimeError, 'not owned'): adapter.start_and_verify('2' * 40)
            self.assertEqual(listener.call_count, 1)
            self.assertFalse(adapter.stopped)

    def test_restart_timeout_does_not_claim_running(self):
        adapter = object.__new__(pm.ProductionPM2)
        adapter.fd, adapter.pm2, adapter.stopped, adapter.pid = 9, '/fixture/pm2', True, None
        with mock.patch.object(adapter, '_lock'), mock.patch.object(adapter, 'inherited_environment', return_value={'DEPLOY_SHA': '1' * 40}), \
             mock.patch.object(pm.base, 'pm2_command', return_value=['pm2']), \
             mock.patch.object(pm.subprocess, 'run', return_value=types.SimpleNamespace(returncode=0)), \
             mock.patch.object(pm.base, 'verify_pm2', return_value=({}, 123)), \
             mock.patch.object(pm.base, 'validate_listener', side_effect=RuntimeError('health listener unavailable')), \
             mock.patch.object(pm.time, 'monotonic', side_effect=[0, 31]):
            with self.assertRaisesRegex(RuntimeError, 'listener unavailable'): adapter.start_and_verify('2' * 40)
            self.assertFalse(adapter.stopped)
            self.assertIsNone(adapter.pid)

    def test_transaction_with_pm2_contract(self):
        backend_spec = importlib.util.spec_from_file_location('backend_tested', path.with_name('production-backend-adapter.py'))
        backend = importlib.util.module_from_spec(backend_spec)
        backend_spec.loader.exec_module(backend)
        with tempfile.TemporaryDirectory(prefix='getprio-pm2-contract-') as temp:
            root = pathlib.Path(temp).resolve()
            directory = root / 'backend'
            directory.mkdir()
            source, candidate, state = directory / 'src', directory / '.candidate', directory / '.state'
            source.mkdir(); candidate.mkdir()
            (source / 'app.js').write_text('old')
            (candidate / 'app.js').write_text('new')
            adapter = object.__new__(pm.ProductionPM2)
            adapter.fd, adapter.pm2, adapter.stopped, adapter.pid = 9, '/fixture/pm2', False, None
            meta = {'pm_cwd': str(root), 'pm_exec_path': pm.EXECUTABLE, 'args': pm.ARGUMENTS,
                    'status': 'online', 'env': {'SECRET': 'synthetic', 'DEPLOY_SHA': '1' * 40, 'PM2_HOME': str(pm.base.PRODUCTION_PM2_HOME)}}
            row = {'name': 'getprio-api', 'pid': 123, 'pm2_env': meta}
            def command(binary, args):
                if args[0] == 'stop': meta['status'], row['pid'] = 'stopped', 0
                elif args[0] == 'restart': meta['status'], row['pid'] = 'online', 123
            def jlist(*args, **kwargs):
                if kwargs.get('env', {}).get('DEPLOY_SHA'):
                    meta['env']['DEPLOY_SHA'] = kwargs['env']['DEPLOY_SHA']
                    meta['status'], row['pid'] = 'online', 123
                return types.SimpleNamespace(stdout=json.dumps([row]).encode(), returncode=0)
            with mock.patch.object(adapter, '_lock'), mock.patch.object(pm.base, 'PRODUCTION_ROOT', root), \
                 mock.patch.object(pm.base, 'pm2_command', return_value=['pm2']), mock.patch.object(pm.base, 'pm2_environment', return_value={}), \
                 mock.patch.object(pm.subprocess, 'run', side_effect=jlist), mock.patch.object(pm.base, 'run_pm2', side_effect=command), \
                 mock.patch.object(pm.base, 'verify_pm2', return_value=({}, 123)), mock.patch.object(pm.base, 'wait_for_stopped'), \
                 mock.patch.object(pm.base, 'validate_listener'), mock.patch.object(pm.base, 'healthy', return_value=True):
                validate = lambda value: self.assertEqual(value, root)
                anchor = backend.prepare_fixture(root, candidate, state, adapter, target='2' * 40, validate_fixture=validate)
                self.assertEqual(backend.apply_fixture(root, state, anchor, adapter, validate_fixture=validate), 'released')
                self.assertEqual((source / 'app.js').read_text(), 'new')


if __name__ == '__main__':
    unittest.main()

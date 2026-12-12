import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / 'getprio-sandbox-bootstrap.py'
spec = importlib.util.spec_from_file_location('sandbox_bootstrap', path)
operator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator)


class Bootstrap(unittest.TestCase):
    def test_both_phases_share_pending_identity_and_receipts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            source = root / 'scripts/getprio-sandbox-bootstrap.py'
            source.parent.mkdir()
            source.touch()
            identity = (1, 2, 3, 4)
            common = {'version': 1, 'markerDev': 3, 'markerIno': 4, 'release': 'a' * 40, 'sourceDigest': 'b' * 64}
            values = {
                'accounts.json': {'release': 'a' * 40, 'sourceDigest': 'b' * 64},
                'cluster-init.json': {'release': 'a' * 40, 'sourceDigest': 'b' * 64},
                'accounts-receipt.json': {**common, 'users': {'getprio-sandbox-db': 201}, 'groups': {'getprio-sandbox-db': 301}},
                'cluster-init-receipt.json': {**common, 'serviceUid': 201, 'serviceGid': 301, 'clusterFingerprint': 'c' * 64},
            }
            calls = []
            helper = SimpleNamespace(verify_lock=lambda fd: identity if fd == 7 else None,
                read_protected=lambda p, *args, **kwargs: json.dumps(values[p.name]).encode(), closure_digest=lambda: 'b' * 64)
            accounts = SimpleNamespace(parse_manifest=json.loads, main=lambda: calls.append('accounts') or 75)
            cluster = SimpleNamespace(parse_manifest=json.loads, main=lambda: calls.append('cluster') or 75)
            def load(name, expected_hash=None):
                if name == 'getprio-sandbox-provision-operator.py': return helper
                return accounts if name == 'getprio-sandbox-accounts.py' else cluster
            with patch.object(operator, 'ROOT', root), patch.object(operator, 'CONTROL', root), \
                 patch.object(operator, '__file__', str(source)), patch.object(operator, 'load_operator', side_effect=load), \
                 patch.object(operator.os, 'geteuid', return_value=0), \
                 patch.object(operator.sys, 'argv', ['fixture', '--writers-independently-frozen']), \
                 patch.dict(os.environ, {'GETPRIO_RUNTIME_LOCK_FD': '7'}):
                self.assertEqual(operator.main(), 75)
                self.assertEqual(calls, ['accounts', 'cluster'])
                values['cluster-init-receipt.json']['serviceUid'] = 999
                with self.assertRaises(ValueError): operator.main()
                values['cluster-init-receipt.json']['serviceUid'] = 201
                values['accounts-receipt.json']['users'] = {}
                calls.clear()
                with self.assertRaises(ValueError): operator.main()
                self.assertEqual(calls, ['accounts'])
                values['accounts-receipt.json']['markerIno'] = 9
                calls.clear()
                with self.assertRaises(ValueError): operator.main()
                self.assertEqual(calls, ['accounts'])
                values['cluster-init.json']['release'] = 'd' * 40
                calls.clear()
                with self.assertRaises(ValueError): operator.main()
                self.assertEqual(calls, [])
                values['cluster-init.json']['release'] = 'a' * 40
                accounts.main = lambda: (_ for _ in ()).throw(ValueError('synthetic account failure'))
                with self.assertRaises(ValueError): operator.main()
                self.assertEqual(calls, [])


if __name__ == '__main__': unittest.main()

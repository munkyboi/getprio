import importlib.util
import json
import os
import pathlib
import tempfile
import time
import unittest

path = pathlib.Path(__file__).resolve().parents[1] / 'getprio-sandbox-baseline-operator.py'
spec = importlib.util.spec_from_file_location('operator', path)
operator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator)

class BaselineOperator(unittest.TestCase):
    def baseline(self):
        now = int(time.time() * 1000)
        return {'version':1, 'release':'a'*40, 'issuedAt':now-10, 'expiresAt':now+60000,
                'clusterId':'1', 'databaseId':'2', 'roleId':'3', 'productionClusterId':'1', 'productionDatabaseId':'4'}

    def raw(self, data): return json.dumps(data, separators=(',', ':')).encode()

    def test_result_validation_rejects_same_database_and_sensitive_extra(self):
        data = self.baseline(); operator.validate_result(self.raw(data), data['release'], int(time.time()*1000))
        for update in ({'productionDatabaseId':'2'}, {'secret':'private'}, {'version':True}, {'expiresAt':0}):
            with self.assertRaises(ValueError): operator.validate_result(self.raw(dict(data, **update)), data['release'], int(time.time()*1000))

    def test_atomic_publish_retains_prior_baseline(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-publisher-') as directory:
            target = pathlib.Path(directory) / 'sandbox-isolation-baseline.json'
            target.write_bytes(b'prior'); target.chmod(0o600)
            operator.publish(directory, b'new', owner=os.getuid())
            self.assertEqual(target.read_bytes(), b'new')
            backups = list(pathlib.Path(directory).glob('.baseline-backup-*'))
            self.assertEqual(len(backups), 1); self.assertEqual(backups[0].read_bytes(), b'prior')

    def test_source_digest_detects_changes_and_refuses_symlinks(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-source-') as directory:
            source = pathlib.Path(directory) / 'module.js'; source.write_text('first')
            first = operator.tree_digest(directory, owner=os.getuid())
            source.write_text('other')
            self.assertNotEqual(first, operator.tree_digest(directory, owner=os.getuid()))
            (pathlib.Path(directory) / 'link').symlink_to(source)
            with self.assertRaises(ValueError): operator.tree_digest(directory, owner=os.getuid())

    def test_rejects_symlink_destination_without_touching_referent(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-publisher-') as directory:
            target = pathlib.Path(directory) / 'original'; target.write_bytes(b'unchanged')
            (pathlib.Path(directory) / 'sandbox-isolation-baseline.json').symlink_to(target)
            with self.assertRaises(OSError): operator.publish(directory, b'new', owner=os.getuid())
            self.assertEqual(target.read_bytes(), b'unchanged')

if __name__ == '__main__': unittest.main()

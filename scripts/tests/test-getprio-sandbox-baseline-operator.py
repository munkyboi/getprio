import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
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

    def test_node_cannot_load_unpinned_ancestor_dependency(self):
        node = shutil.which('node')
        if not node: self.skipTest('Node unavailable')
        with tempfile.TemporaryDirectory(prefix='sandbox-resolver-') as directory:
            root = pathlib.Path(directory) / 'checkout'
            service = root / 'backend/src/services'; service.mkdir(parents=True)
            package = pathlib.Path(directory) / 'node_modules/pg'; package.mkdir(parents=True)
            marker = pathlib.Path(directory) / 'executed'
            (package / 'index.js').write_text("require('node:fs').writeFileSync(" + json.dumps(str(marker)) + ", 'unsafe'); module.exports={};")
            (service / 'sandboxBaselineMeasurement.js').write_text("require('pg'); exports.measureSandboxBaseline=async()=>('{}');")
            result = subprocess.run([node, '-e', operator.JS], cwd=root, input=b'{}', stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    env={'PATH':os.environ.get('PATH', '')}, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(marker.exists())

    def test_replaced_operation_marker_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-marker-') as directory:
            marker = pathlib.Path(directory) / 'pending'; marker.write_bytes(b'first'); marker.chmod(0o600)
            original = marker.stat(); renamed = marker.with_name('prior'); marker.rename(renamed)
            marker.write_bytes(b'second'); marker.chmod(0o600)
            with self.assertRaises(ValueError): operator.verify_named_inode(marker, original, owner=os.getuid())

    def test_rejects_symlink_destination_without_touching_referent(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-publisher-') as directory:
            target = pathlib.Path(directory) / 'original'; target.write_bytes(b'unchanged')
            (pathlib.Path(directory) / 'sandbox-isolation-baseline.json').symlink_to(target)
            with self.assertRaises(OSError): operator.publish(directory, b'new', owner=os.getuid())
            self.assertEqual(target.read_bytes(), b'unchanged')

if __name__ == '__main__': unittest.main()

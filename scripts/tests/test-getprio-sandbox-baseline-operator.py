import importlib.util
import json
import io
import hashlib
from unittest.mock import patch
from contextlib import ExitStack, contextmanager
from types import SimpleNamespace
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
        data = self.baseline()
        with patch.object(operator, 'PRODUCTION_DB', hashlib.sha256(b'1:4').hexdigest()):
            operator.validate_result(self.raw(data), data['release'], int(time.time()*1000))
            for update in ({'productionDatabaseId':'2'}, {'productionDatabaseId':'5'}, {'secret':'private'}, {'version':True}, {'expiresAt':0}):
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

    def test_node_injects_only_the_fixed_sandbox_bridge_factory(self):
        node = shutil.which('node')
        if not node: self.skipTest('Node unavailable')
        with tempfile.TemporaryDirectory(prefix='sandbox-baseline-child-') as directory:
            root=pathlib.Path(directory); service=root/'backend/src/services'; service.mkdir(parents=True)
            scripts=root/'scripts'; scripts.mkdir()
            (scripts/'sandbox-provision-client.cjs').write_text("exports.createSandboxProvisionClient=()=>({marker:'trusted'})")
            (service/'sandboxBaselineMeasurement.js').write_text("exports.measureSandboxBaseline=async v=>{if(!v.sandboxBridge||v.sandboxClientFactory().marker!=='trusted')throw Error();return '{}'}")
            result=subprocess.run([node,'-e',operator.JS],cwd=root,input=b'{"sandboxBridge":true}',stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                                  env={'PATH':os.environ.get('PATH','')},timeout=10)
            self.assertEqual((result.returncode,result.stdout),(0,b'{}'))

    def test_replaced_operation_marker_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-marker-') as directory:
            marker = pathlib.Path(directory) / 'pending'; marker.write_bytes(b'first'); marker.chmod(0o600)
            original = marker.stat(); renamed = marker.with_name('prior'); marker.rename(renamed)
            marker.write_bytes(b'second'); marker.chmod(0o600)
            with self.assertRaises(ValueError): operator.verify_named_inode(marker, original, owner=os.getuid())

    def test_private_simulated_transaction_publishes_and_retains_marker_on_failure(self):
        # Every target is under this owned temporary root; no real process/host.
        with tempfile.TemporaryDirectory(prefix='sandbox-transaction-') as directory:
            root = pathlib.Path(directory); checkout = root / 'checkout'; control = root / 'control'
            checkout.mkdir(); control.mkdir(); (checkout / 'backend').mkdir(); (checkout / 'scripts').mkdir()
            (checkout / 'package.json').write_text('{}'); (checkout / 'package-lock.json').write_text('{}')
            (control / 'writer.lock').write_bytes(b''); (control / 'writer.lock').chmod(0o600)
            (control / 'installation.complete').write_bytes(b'getprio-runtime-lock-v1\n'); (control / 'installation.complete').chmod(0o600)
            node = root / 'node'; node.write_bytes(b'synthetic-node'); node.chmod(0o600)
            destination = root / 'output'; destination.mkdir(); credentials = root / 'credentials.json'
            original_protected = operator.protected; original_digest = operator.tree_digest
            original_publish = operator.publish; original_verify = operator.verify_named_inode
            def private_path(path, directory, *, private=False):
                path = pathlib.Path(path)
                if path == pathlib.Path('/etc/machine-id'): return SimpleNamespace()
                if root not in path.parents and path != root: raise AssertionError('unexpected path')
                st = os.lstat(path)
                if st.st_uid != os.getuid() or (directory and not path.is_dir()) or (not directory and not path.is_file()): raise ValueError('unsafe fixture')
                return st
            real_open = open
            def fixture_open(file, *args, **kwargs):
                if str(file) == '/etc/machine-id': return io.BytesIO(b'synthetic-machine')
                return real_open(file, *args, **kwargs)
            with ExitStack() as stack:
                for key, value in {'ROOT':checkout, 'CONTROL':control, 'CREDENTIALS':credentials,
                                   'DESTINATION':destination / 'sandbox-isolation-baseline.json', 'NODE':str(node),
                                   'MACHINE_SHA256':hashlib.sha256(b'synthetic-machine').hexdigest(),
                                   'NODE_SHA256':hashlib.sha256(b'synthetic-node').hexdigest(),
                                   'PRODUCTION_DB':hashlib.sha256(b'1:4').hexdigest()}.items():
                    stack.enter_context(patch.object(operator, key, value))
                stack.enter_context(patch.object(operator.os, 'geteuid', return_value=0))
                stack.enter_context(patch.object(operator.sys, 'argv', ['fixture', '--writers-independently-frozen']))
                stack.enter_context(patch.object(operator, 'protected', side_effect=private_path))
                stack.enter_context(patch.object(operator, 'ancestors', return_value=None))
                stack.enter_context(patch.object(operator, 'tree_digest', side_effect=lambda p: original_digest(p, owner=os.getuid())))
                stack.enter_context(patch.object(operator, 'publish', side_effect=lambda d, r, owner: original_publish(d, r, owner=os.getuid())))
                stack.enter_context(patch.object(operator, 'verify_named_inode', side_effect=lambda p, e, owner: original_verify(p, e, owner=os.getuid())))
                stack.enter_context(patch('builtins.open', side_effect=fixture_open))
                config = {'productionUrl':'postgres://fixture/a', 'sandboxUrl':'postgres://fixture/b',
                          'release':'a'*40, 'sourceDigest':operator.closure_digest()}
                credentials.write_text(json.dumps(config)); credentials.chmod(0o600)
                result = self.raw(self.baseline())
                with patch.object(operator.subprocess, 'run', return_value=SimpleNamespace(stdout=result)) as child:
                    operator.main()
                    self.assertNotIn(b'postgres://fixture', ' '.join(child.call_args.args[0]).encode())
                self.assertEqual((destination / 'sandbox-isolation-baseline.json').read_bytes(), result)
                self.assertFalse((control / 'operation.pending').exists())
                events=[]
                @contextmanager
                def bridge(fd, identity):
                    events.append(('start',fd,identity))
                    try: yield
                    finally: events.append(('stop',fd,identity))
                helper=SimpleNamespace(verify_lock=lambda fd:(1,2,3,4),bridge_context=bridge)
                credentials.write_text(json.dumps({**config,'clusterMode':'separate',
                    'sandboxClusterFingerprint':hashlib.sha256(b'7').hexdigest(),'sandboxDatabaseId':'2','sandboxRoleId':'3'})); credentials.chmod(0o600)
                separate_result=self.raw(dict(self.baseline(),clusterId='7'))
                with patch.object(operator,'load_bridge_helper',return_value=helper), \
                     patch.object(operator.subprocess,'run',return_value=SimpleNamespace(stdout=separate_result)) as separate_child:
                    operator.main()
                self.assertEqual([event[0] for event in events],['start','stop'])
                self.assertTrue(json.loads(separate_child.call_args.kwargs['input'])['sandboxBridge'])
                self.assertFalse((control / 'operation.pending').exists())
                wrong_result=self.raw(dict(self.baseline(),clusterId='7',roleId='99'))
                with patch.object(operator,'load_bridge_helper',return_value=helper), \
                     patch.object(operator.subprocess,'run',return_value=SimpleNamespace(stdout=wrong_result)):
                    with self.assertRaises(ValueError): operator.main()
                self.assertEqual((destination / 'sandbox-isolation-baseline.json').read_bytes(),separate_result)
                self.assertTrue((control / 'operation.pending').exists())
                (control / 'operation.pending').unlink()
                credentials.write_text(json.dumps(config)); credentials.chmod(0o600)
                with patch.object(operator.subprocess, 'run', side_effect=RuntimeError('private')):
                    with self.assertRaises(RuntimeError): operator.main()
                self.assertTrue((control / 'operation.pending').exists())
                self.assertEqual((destination / 'sandbox-isolation-baseline.json').read_bytes(), separate_result)

    def test_rejects_symlink_destination_without_touching_referent(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-publisher-') as directory:
            target = pathlib.Path(directory) / 'original'; target.write_bytes(b'unchanged')
            (pathlib.Path(directory) / 'sandbox-isolation-baseline.json').symlink_to(target)
            with self.assertRaises(OSError): operator.publish(directory, b'new', owner=os.getuid())
            self.assertEqual(target.read_bytes(), b'unchanged')

if __name__ == '__main__': unittest.main()

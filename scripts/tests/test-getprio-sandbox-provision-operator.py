import importlib.util
import io
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from contextlib import ExitStack, contextmanager
from types import SimpleNamespace
from unittest.mock import patch
import hashlib

script = pathlib.Path(__file__).resolve().parents[1] / 'getprio-sandbox-provision-operator.py'
spec = importlib.util.spec_from_file_location('operator', script)
operator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator)

class ProvisionOperator(unittest.TestCase):
    def test_bridge_context_binds_service_pid_and_lock(self):
        source = b'def provision_bridge(**kw): return kw\n'
        identity = (1,2,3,4)
        with patch.object(operator,'ancestors'), patch.object(operator,'protected'), \
             patch.object(operator,'read_protected',return_value=source), patch.object(operator,'verify_lock',return_value=identity), \
             patch.object(operator.subprocess,'run',return_value=SimpleNamespace(stdout=b'123\n')) as systemctl:
            result = operator.bridge_context(7, identity)
            self.assertEqual((result['fd'],result['lock_identity'],result['db_pid']),(7,identity,123))
            self.assertEqual(systemctl.call_args.args[0][0],'/usr/bin/systemctl')
        with patch.object(operator,'ancestors'), patch.object(operator,'protected'), \
             patch.object(operator.subprocess,'run',return_value=SimpleNamespace(stdout=b'0\n')):
            with self.assertRaises(ValueError): operator.bridge_context(7, identity)
    def test_hash_detects_changes_and_symlinks(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-source-') as directory:
            item = pathlib.Path(directory) / 'module.js'; item.write_text('first')
            before = operator.tree_digest(directory, owner=os.getuid()); item.write_text('other')
            self.assertNotEqual(before, operator.tree_digest(directory, owner=os.getuid()))
            (pathlib.Path(directory) / 'link').symlink_to(item)
            with self.assertRaises(ValueError): operator.tree_digest(directory, owner=os.getuid())

    def test_ancestor_dependency_cannot_execute(self):
        node = shutil.which('node')
        if not node: self.skipTest('Node unavailable')
        with tempfile.TemporaryDirectory(prefix='sandbox-dependency-') as directory:
            root = pathlib.Path(directory) / 'checkout'; backend = root / 'backend'; backend.mkdir(parents=True)
            (backend / 'package.json').write_text('{}')
            pg = pathlib.Path(directory) / 'node_modules/pg'; pg.mkdir(parents=True)
            marker = pathlib.Path(directory) / 'executed'
            (pg / 'index.js').write_text("require('node:fs').writeFileSync(" + json.dumps(str(marker)) + ", 'unsafe');")
            result = subprocess.run([node, '-e', operator.JS], cwd=root, input=b'{}', stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, env={'PATH':os.environ.get('PATH','')}, timeout=10)
            self.assertNotEqual(result.returncode, 0); self.assertFalse(marker.exists())

    def test_node_entry_uses_in_tree_dependencies_and_target_database(self):
        node = shutil.which('node')
        if not node: self.skipTest('Node unavailable')
        with tempfile.TemporaryDirectory(prefix='sandbox-child-') as directory:
            root = pathlib.Path(directory); backend = root / 'backend'; backend.mkdir()
            (backend / 'package.json').write_text('{}')
            pg = backend / 'node_modules/pg'; pg.mkdir(parents=True)
            (pg / 'index.js').write_text('exports.Client=class Client {};')
            service = backend / 'src/services'; service.mkdir(parents=True)
            (service / 'sandboxKeyControlPlane.js').write_text("exports.createPrimaryClientFactory=({connectionString})=>()=>({async connect(){},async end(){},async query(q){if(q.startsWith('SELECT oid::text AS id FROM pg_catalog.pg_roles'))return {rows:[{id:'4'}]};if(q.includes('production_id'))return {rows:[{cluster_id:'1',production_id:'2'}]};return {rows:[{cluster_id:'1',sandbox_id:'3',owner_id:'5',runtime_id:'6'}]}},url:connectionString});")
            scripts = root / 'scripts'; scripts.mkdir()
            (scripts / 'sandbox-provision-client.cjs').write_text("const {createPrimaryClientFactory}=require('../backend/src/services/sandboxKeyControlPlane');exports.createSandboxProvisionClient=({connectionString,Client,timeoutMs})=>createPrimaryClientFactory({connectionString,Client,timeoutMs})();")
            (scripts / 'getprio-sandbox-provisioner.cjs').write_text("exports.provisionSandbox=async o=>{if(!await o.persistMarker())throw Error();const c=await o.connectTarget('getprio_sandbox');const u=new URL(c.url);if(u.protocol!=='postgres:'||u.hostname!=='127.0.0.1'||u.pathname!=='/getprio_sandbox'||u.search||u.hash)throw Error();return {pendingReview:true}};")
            data = json.dumps({'adminUrl':'postgres://fixture@127.0.0.1/postgres','productionUrl':'postgres://fixture@127.0.0.1/production','db':'a'*64,'role':hashlib.sha256(b'1:4').hexdigest()}).encode()
            result = subprocess.run([node, '-e', operator.JS], cwd=root, input=data, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, env={'PATH':os.environ.get('PATH','')}, timeout=10)
            self.assertEqual(result.returncode, 0); self.assertEqual(json.loads(result.stdout), {'clusterId':'1','sandboxId':'3','ownerId':'5','runtimeId':'6','productionId':'2','productionRoleId':'4'})

    def test_evidence_rejects_wrong_identity_and_role_alias(self):
        evidence = {'clusterId':'1','sandboxId':'3','ownerId':'5','runtimeId':'6','productionId':'2','productionRoleId':'4'}
        with patch.object(operator, 'PROD_DB', hashlib.sha256(b'1:2').hexdigest()), patch.object(operator, 'PROD_ROLE', hashlib.sha256(b'1:4').hexdigest()):
            self.assertEqual(operator.validate_evidence(json.dumps(evidence).encode()), evidence)
            for key, value in [('productionId','9'),('sandboxId','2'),('ownerId','4'),('runtimeId','5')]:
                invalid = dict(evidence, **{key:value})
                with self.assertRaises(ValueError): operator.validate_evidence(json.dumps(invalid).encode())

    def test_separate_cluster_evidence_uses_both_cluster_ids_and_pinned_sandbox(self):
        evidence = {'sandboxClusterId':'7','productionClusterId':'1','sandboxId':'2','ownerId':'4','runtimeId':'6','productionId':'2','productionRoleId':'4'}
        sandbox_pin = hashlib.sha256(b'7').hexdigest()
        with patch.object(operator, 'PROD_DB', hashlib.sha256(b'1:2').hexdigest()), patch.object(operator, 'PROD_ROLE', hashlib.sha256(b'1:4').hexdigest()):
            # OIDs may coincide across clusters without describing the same object.
            self.assertEqual(operator.validate_evidence(json.dumps(evidence).encode(), 'separate', sandbox_pin), evidence)
            encoded = json.dumps(evidence).encode()
            with self.assertRaises(ValueError): operator.validate_evidence(encoded, 'separate', '0'*64)
            for key, value in [('sandboxClusterId','1'), ('productionClusterId','8'), ('productionRoleId','9'), ('runtimeId','4')]:
                encoded_invalid = json.dumps(dict(evidence, **{key:value})).encode()
                with self.assertRaises(ValueError): operator.validate_evidence(encoded_invalid, 'separate', sandbox_pin)
            unicode_id = json.dumps(dict(evidence, sandboxId='1١')).encode()
            with self.assertRaises(ValueError): operator.validate_evidence(unicode_id, 'separate', sandbox_pin)

    def test_separate_cluster_child_queries_production_roles_from_production(self):
        node = shutil.which('node')
        if not node: self.skipTest('Node unavailable')
        with tempfile.TemporaryDirectory(prefix='sandbox-child-separate-') as directory:
            root = pathlib.Path(directory); backend = root / 'backend'; backend.mkdir()
            (backend / 'package.json').write_text('{}')
            pg = backend / 'node_modules/pg'; pg.mkdir(parents=True)
            (pg / 'index.js').write_text('exports.Client=class Client {};')
            service = backend / 'src/services'; service.mkdir(parents=True)
            (service / 'sandboxKeyControlPlane.js').write_text("exports.createPrimaryClientFactory=({connectionString})=>()=>({async connect(){},async end(){},async query(q){const p=connectionString.includes('/production');if(q.startsWith('SELECT oid::text AS id FROM pg_catalog.pg_roles'))return {rows:p?[{id:'4'}]:[{id:'99'}]};if(q.includes('production_id'))return {rows:[{cluster_id:'1',production_id:'2'}]};return {rows:[{cluster_id:'7',sandbox_id:'3',owner_id:'5',runtime_id:'6'}]}},url:connectionString});")
            scripts = root / 'scripts'; scripts.mkdir()
            (scripts / 'sandbox-provision-client.cjs').write_text("const {createPrimaryClientFactory}=require('../backend/src/services/sandboxKeyControlPlane');exports.createSandboxProvisionClient=({connectionString,Client,timeoutMs})=>createPrimaryClientFactory({connectionString,Client,timeoutMs})();")
            (scripts / 'getprio-sandbox-provisioner.cjs').write_text("exports.provisionSandbox=async o=>{if(o.clusterMode!=='separate'||o.sandboxClusterFingerprint!=='b'.repeat(64)||!await o.persistMarker())throw Error();const c=await o.connectTarget('getprio_sandbox');if(new URL(c.url).pathname!=='/getprio_sandbox')throw Error()};")
            data = json.dumps({'adminUrl':'postgres://fixture@127.0.0.1:55432/postgres','productionUrl':'postgres://fixture@127.0.0.1:55433/production','db':'a'*64,'role':hashlib.sha256(b'1:4').hexdigest(),'clusterMode':'separate','sandboxClusterFingerprint':'b'*64}).encode()
            result = subprocess.run([node, '-e', operator.JS], cwd=root, input=data, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, env={'PATH':os.environ.get('PATH','')}, timeout=10)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stdout), {'sandboxClusterId':'7','productionClusterId':'1','sandboxId':'3','ownerId':'5','runtimeId':'6','productionId':'2','productionRoleId':'4'})

    def test_simulated_private_operation_keeps_pending_and_hides_credentials(self):
        # No host/root access: all fixed paths are redirected into our temp dir,
        # identity and Node child are synthetic, and no database is contacted.
        with tempfile.TemporaryDirectory(prefix='sandbox-provision-') as directory:
            root = pathlib.Path(directory).resolve(); checkout = root / 'checkout'; control = root / 'control'
            checkout.mkdir(); control.mkdir()
            for name in ('backend','scripts','database'): (checkout / name).mkdir()
            for name in ('package.json','package-lock.json'): (checkout / name).write_text('{}')
            fixture_script = checkout / 'scripts/getprio-sandbox-provision-operator.py'; fixture_script.write_text('# synthetic')
            lock = control / 'writer.lock'; lock.write_bytes(b''); lock.chmod(0o600)
            marker = control / 'operation.pending'; marker.write_bytes(b'pending'); marker.chmod(0o600)
            complete = control / 'installation.complete'; complete.write_bytes(b'getprio-runtime-lock-v1\n'); complete.chmod(0o600)
            node = root / 'node'; node.write_bytes(b'synthetic-node'); node.chmod(0o600)
            manifest = root / 'credentials.json'
            real_open = open; digest = operator.tree_digest
            def fixture_open(file, *args, **kwargs):
                if str(file) == '/etc/machine-id': return io.BytesIO(b'synthetic-machine')
                return real_open(file, *args, **kwargs)
            def private_path(file, directory, private=False):
                file = pathlib.Path(file)
                if file == pathlib.Path('/etc/machine-id'): return SimpleNamespace(st_size=len(b'synthetic-machine'), st_dev=0, st_ino=0)
                if root not in file.parents and file != root: raise AssertionError('unexpected fixture path')
                info = os.lstat(file)
                if info.st_uid != os.getuid() or (directory and not file.is_dir()) or (not directory and not file.is_file()): raise ValueError('unsafe fixture')
                return info
            with ExitStack() as stack:
                for key, value in {'ROOT':checkout, 'LOCK':lock, 'PENDING':marker, 'MANIFEST':manifest, 'NODE':node,
                                   'NODE_SHA256':hashlib.sha256(b'synthetic-node').hexdigest(),
                                   'MACHINE_SHA256':hashlib.sha256(b'synthetic-machine').hexdigest(), 'PROD_DB':hashlib.sha256(b'1:2').hexdigest(), 'PROD_ROLE':hashlib.sha256(b'1:4').hexdigest(), '__file__':str(fixture_script)}.items():
                    stack.enter_context(patch.object(operator, key, value))
                stack.enter_context(patch.object(operator.os, 'geteuid', return_value=0))
                stack.enter_context(patch.object(operator.sys, 'argv', ['fixture','--writers-independently-frozen']))
                stack.enter_context(patch.object(operator, 'ancestors', return_value=None))
                stack.enter_context(patch.object(operator, 'protected', side_effect=private_path))
                # Fixture root has no machine-id; mock only that read.
                real_read = operator.read_protected
                stack.enter_context(patch.object(operator, 'read_protected', side_effect=lambda p, limit, private=False: b'synthetic-machine' if str(p)=='/etc/machine-id' else real_read(p,limit,private)))
                stack.enter_context(patch.object(operator, 'tree_digest', side_effect=lambda p: digest(p,owner=os.getuid())))
                stack.enter_context(patch.object(operator, 'verify_lock', return_value=(1,2,3,4)))
                stack.enter_context(patch('builtins.open', side_effect=fixture_open))
                stack.enter_context(patch.dict(os.environ, {'GETPRIO_RUNTIME_LOCK_FD':'7'}))
                config = {'adminUrl':'postgres://fixture:secret@127.0.0.1/postgres',
                          'productionUrl':'postgres://fixture:secret@127.0.0.1/production',
                          'sourceDigest':operator.closure_digest(), 'release':'a'*40}
                manifest.write_text(json.dumps(config)); manifest.chmod(0o600)
                evidence = {'clusterId':'1','sandboxId':'3','ownerId':'5','runtimeId':'6','productionId':'2','productionRoleId':'4'}
                with patch.object(operator.subprocess, 'run', return_value=SimpleNamespace(stdout=json.dumps(evidence).encode())) as child:
                    self.assertEqual(operator.main(),75)
                self.assertTrue(marker.exists()); self.assertIn(7, child.call_args.kwargs['pass_fds'])
                receipt = root / 'provision-receipt.json'
                self.assertEqual(json.loads(receipt.read_text())['sandboxId'], '3')
                self.assertEqual(receipt.stat().st_mode & 0o777, 0o600)
                self.assertNotIn('secret', receipt.read_text())
                receipt.unlink()
                config['clusterMode']='separate'; config['sandboxClusterFingerprint']=hashlib.sha256(b'7').hexdigest()
                manifest.write_text(json.dumps(config)); manifest.chmod(0o600)
                separate = {'sandboxClusterId':'7','productionClusterId':'1','sandboxId':'3','ownerId':'5','runtimeId':'6','productionId':'2','productionRoleId':'4'}
                bridge_events = []
                @contextmanager
                def bridge(fd, identity):
                    bridge_events.append(('start',fd,identity))
                    try: yield
                    finally: bridge_events.append(('stop',fd,identity))
                with patch.object(operator,'bridge_context',side_effect=bridge), patch.object(operator.subprocess, 'run', return_value=SimpleNamespace(stdout=json.dumps(separate).encode())) as separate_child:
                    self.assertEqual(operator.main(),75)
                self.assertEqual([event[0] for event in bridge_events], ['start','stop'])
                receipt_data = json.loads(receipt.read_text())
                self.assertEqual(receipt_data['version'],2)
                self.assertEqual(receipt_data['sandboxClusterFingerprint'],config['sandboxClusterFingerprint'])
                self.assertEqual(receipt_data['productionClusterId'],'1')
                self.assertEqual(json.loads(separate_child.call_args.kwargs['input'])['clusterMode'],'separate')
                self.assertTrue(marker.exists()); self.assertNotIn('secret', receipt.read_text())
                with patch.object(operator.subprocess, 'run') as duplicate:
                    with self.assertRaises(ValueError): operator.main()
                    duplicate.assert_not_called()
                self.assertNotIn('fixture:secret', ' '.join(child.call_args.args[0]))
                config['productionUrl']='postgres://fixture:secret@outside.invalid/production'
                manifest.write_text(json.dumps(config)); manifest.chmod(0o600)
                with patch.object(operator.subprocess, 'run') as child:
                    with self.assertRaises(ValueError): operator.main()
                    child.assert_not_called()
                self.assertTrue(marker.exists())
                config['productionUrl']='postgres://fixture:secret@127.0.0.1/production?host=outside.invalid'
                manifest.write_text(json.dumps(config)); manifest.chmod(0o600)
                with patch.object(operator.subprocess, 'run') as child:
                    with self.assertRaises(ValueError): operator.main()
                    child.assert_not_called()
                self.assertTrue(marker.exists())

if __name__ == '__main__': unittest.main()

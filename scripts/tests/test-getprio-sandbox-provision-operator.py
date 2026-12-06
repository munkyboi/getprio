import importlib.util
import io
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import patch
import hashlib

script = pathlib.Path(__file__).resolve().parents[1] / 'getprio-sandbox-provision-operator.py'
spec = importlib.util.spec_from_file_location('operator', script)
operator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator)

class ProvisionOperator(unittest.TestCase):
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
            (service / 'sandboxKeyControlPlane.js').write_text("exports.createPrimaryClientFactory=({connectionString})=>()=>({async connect(){},async end(){},url:connectionString});")
            scripts = root / 'scripts'; scripts.mkdir()
            (scripts / 'getprio-sandbox-provisioner.cjs').write_text("exports.provisionSandbox=async o=>{if(!await o.persistMarker())throw Error();const c=await o.connectTarget('getprio_sandbox');const u=new URL(c.url);if(u.protocol!=='postgres:'||u.hostname!=='127.0.0.1'||u.pathname!=='/getprio_sandbox'||u.search||u.hash)throw Error();return {pendingReview:true}};")
            data = json.dumps({'adminUrl':'postgres://fixture@127.0.0.1/postgres','productionUrl':'postgres://fixture@127.0.0.1/production','db':'a'*64,'role':'b'*64}).encode()
            result = subprocess.run([node, '-e', operator.JS], cwd=root, input=data, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, env={'PATH':os.environ.get('PATH','')}, timeout=10)
            self.assertEqual(result.returncode, 0); self.assertEqual(result.stdout, b'pending-review')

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
                                   'MACHINE_SHA256':hashlib.sha256(b'synthetic-machine').hexdigest(), '__file__':str(fixture_script)}.items():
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
                with patch.object(operator.subprocess, 'run', return_value=SimpleNamespace(stdout=b'pending-review')) as child:
                    self.assertEqual(operator.main(),75)
                self.assertTrue(marker.exists()); self.assertIn(7, child.call_args.kwargs['pass_fds'])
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

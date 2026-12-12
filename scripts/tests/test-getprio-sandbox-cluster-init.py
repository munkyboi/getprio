import hashlib
import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import patch

script = pathlib.Path(__file__).resolve().parents[1] / 'getprio-sandbox-cluster-init.py'
spec = importlib.util.spec_from_file_location('cluster_init', script)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SandboxClusterInit(unittest.TestCase):
    def test_manifest_and_cluster_identifier_validation(self):
        manifest = {'sourceDigest':'a'*64, 'release':'b'*40, 'initdbSha256':'c'*64,
                    'controldataSha256':'d'*64, 'setprivSha256':'e'*64, 'dashSha256':'1'*64, 'catSha256':'2'*64, 'adminPassword':'f'*32}
        self.assertEqual(module.parse_manifest(json.dumps(manifest)), manifest)
        for invalid in (dict(manifest, adminPassword='bad\n'), dict(manifest, release='bad'), dict(manifest, extra='x')):
            with self.assertRaises(ValueError): module.parse_manifest(json.dumps(invalid))
        with self.assertRaises(ValueError): module.parse_manifest('{"release":"a","release":"b"}')
        self.assertEqual(module.cluster_id(b'Database system identifier: 123456\n'), '123456')
        for invalid in (b'Database system identifier: 0\n', 'Database system identifier: 1١\n'.encode(), b'unrelated', b'x'*65537):
            with self.assertRaises(ValueError): module.cluster_id(invalid)

    def test_mocked_initializer_preserves_marker_and_does_not_expose_password(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-cluster-init-') as directory:
            root = pathlib.Path(directory).resolve(); checkout = root/'checkout'; scripts = checkout/'scripts'; scripts.mkdir(parents=True)
            source = scripts/'getprio-sandbox-cluster-init.py'; source.write_text('# fixture')
            base = root/'base'; base.mkdir(); private = root/'private'; private.mkdir(); manifest_path = private/'cluster-init.json'
            lock_dir = root/'lock'; lock_dir.mkdir(); lock = lock_dir/'writer.lock'; lock.write_text('')
            marker = lock_dir/'operation.pending'; marker.write_text('pending')
            complete = lock_dir/'installation.complete'; complete.write_bytes(b'getprio-runtime-lock-v1\n')
            binaries = [root/'initdb',root/'pg_controldata',root/'setpriv',root/'dash',root/'cat']
            for item in binaries: item.write_bytes(b'fixture')
            digest = hashlib.sha256(b'fixture').hexdigest(); source_digest = 'a'*64; secret = 'A'*32
            manifest = {'sourceDigest':source_digest,'release':'b'*40,'initdbSha256':digest,
                        'controldataSha256':digest,'setprivSha256':digest,'dashSha256':digest,'catSha256':digest,'adminPassword':secret}
            manifest_path.write_text(json.dumps(manifest))
            identity = (1,2,3,4); receipts = []
            def read_protected(file, limit, private=False):
                if str(file) == '/etc/machine-id': return b'machine'
                return pathlib.Path(file).read_bytes()
            helper = SimpleNamespace(LOCK=lock, MACHINE_SHA256=hashlib.sha256(b'machine').hexdigest(),
                ancestors=lambda _:None, protected=lambda p, directory, private=False:os.lstat(p),
                verify_lock=lambda _:identity, read_protected=read_protected,
                file_sha256=lambda p, limit:digest, closure_digest=lambda:source_digest,
                publish_receipt=lambda p, value:receipts.append(value))
            calls = []; init_calls = []
            def run(args, **kwargs):
                calls.append((args, kwargs))
                return SimpleNamespace(stdout=b'Database system identifier: 123456\n')
            def initialize(args, password, env, lock_fd): init_calls.append((args, password, env, lock_fd))
            account = SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid(), pw_name=module.ACCOUNT)
            with ExitStack() as stack:
                for key, value in {'ROOT':checkout,'BASE':base,'DATA':base/'postgres','MANIFEST':manifest_path,
                                   'INITDB':binaries[0], 'CONTROLDATA':binaries[1], 'SETPRIV':binaries[2], 'DASH':binaries[3], 'CAT':binaries[4], '__file__':str(source)}.items():
                    stack.enter_context(patch.object(module,key,value))
                stack.enter_context(patch.object(module.os,'geteuid',return_value=0))
                stack.enter_context(patch.object(module.sys,'argv',['fixture','--writers-independently-frozen']))
                stack.enter_context(patch.object(module,'bootstrap_guard',return_value=helper))
                stack.enter_context(patch.object(module.pwd,'getpwnam',return_value=account))
                stack.enter_context(patch.object(module.pwd,'getpwuid',return_value=account))
                stack.enter_context(patch.object(module.subprocess,'run',side_effect=run))
                stack.enter_context(patch.object(module,'run_initdb',side_effect=initialize))
                stack.enter_context(patch.dict(os.environ,{'GETPRIO_RUNTIME_LOCK_FD':'7'}))
                self.assertEqual(module.main(),75)
                self.assertTrue(marker.exists()); self.assertEqual(len(receipts),1)
                self.assertNotIn(secret, json.dumps(receipts)); self.assertNotIn(secret, ' '.join(init_calls[0][0]))
                self.assertEqual(init_calls[0][1],secret)
                self.assertEqual(receipts[0]['clusterFingerprint'],hashlib.sha256(b'123456').hexdigest())
                with self.assertRaises(ValueError): module.main()
                self.assertEqual(len(calls),1); self.assertEqual(len(init_calls),1)

    def test_timeout_kills_the_private_process_group(self):
        process = SimpleNamespace(pid=1234, returncode=None)
        calls = []
        def communicate(**kwargs):
            calls.append(kwargs)
            if len(calls) == 1: raise subprocess.TimeoutExpired('fixture',180)
        process.communicate = communicate
        with patch.object(module.subprocess,'Popen',return_value=process) as popen, patch.object(module.os,'killpg') as killpg:
            with self.assertRaises(ValueError): module.run_initdb(['fixture'], 's'*32, {}, 7)
        self.assertTrue(popen.call_args.kwargs['start_new_session'])
        killpg.assert_called_once_with(1234,module.signal.SIGKILL)
        self.assertEqual(len(calls),2)


if __name__ == '__main__': unittest.main()

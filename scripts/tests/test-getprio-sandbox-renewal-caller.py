import importlib.util
import hashlib
import json
import pathlib
import subprocess
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('caller',pathlib.Path(__file__).parents[1]/'getprio-sandbox-renewal-caller.py')
caller=importlib.util.module_from_spec(spec); spec.loader.exec_module(caller)


class CallerTest(unittest.TestCase):
    def test_direct_cli_refuses_untrusted_invocation(self):
        path=pathlib.Path(__file__).parents[1]/'getprio-sandbox-renewal-caller.py'
        result=subprocess.run([sys.executable,'-I',str(path)],capture_output=True,check=False)
        self.assertNotEqual(result.returncode,0)
        self.assertIn(b'refused',result.stderr)

    def test_pinned_module_hashes_match_checkout(self):
        scripts=pathlib.Path(__file__).parents[1]
        for filename,digest in caller.MODULES.values():
            self.assertEqual(hashlib.sha256((scripts/filename).read_bytes()).hexdigest(),digest)
    def fixture(self,fail=False,key_fail=False):
        events=[]; identity=(1,2,3,4)
        credentials={'release':'a'*40,'sourceDigest':'b'*64}
        config={'release':'a'*40,'sourceDigest':'b'*64,'accountUrl':'synthetic','roleFingerprint':'c'*64}
        linked=({'release':'a'*40,'sourceDigest':'d'*64},b'provision',b'accounts',b'runtime',5)
        def read(path,_):
            if path==pathlib.Path('/credentials'): return json.dumps(credentials).encode()
            if path==pathlib.Path('/config'): return json.dumps(config).encode()
            if path==pathlib.Path('/key-config'): return json.dumps({**config,'roleFingerprint':'d'*64}).encode()
            return b'original marker'
        bridge=SimpleNamespace(verify_lock=lambda _:identity)
        helper=SimpleNamespace(CREDENTIALS=pathlib.Path('/credentials'),CONTROL=caller.CONTROL,PRODUCTION_DB='e'*64,
            RECOVERY_HELPER='unused',RECOVERY_HELPER_SHA256='unused',read_private=read,closure_digest=lambda:'b'*64,
            load_bridge_helper=lambda:bridge,load_pinned_helper=lambda *_:None,
            linked_receipts=lambda *_:linked,validate_result=lambda *_:events.append('base verified'))
        account=SimpleNamespace(CONFIG=pathlib.Path('/config'),DESTINATION=pathlib.Path('/role'),
            read_baseline=lambda _:b'{"productionClusterId":"1"}',validate_account=lambda *_:events.append('account verified'))
        def publish(*_):
            events.append('pair')
            if fail: raise ValueError('synthetic failure')
        def complete(fd,path,verify,accept,evidence,operation_id=None):
            self.assertEqual(verify(fd),identity); self.assertTrue(accept(evidence)); events.append('completed')
        def publish_key(_fd,renewal):
            self.assertEqual(renewal[1](),identity); events.append('key')
            if key_fail: raise ValueError('synthetic key failure')
        key=SimpleNamespace(CONFIG=pathlib.Path('/key-config'),DESTINATION=pathlib.Path('/key-role'),main=publish_key)
        modules={'baseline':helper,'account':account,'pair':SimpleNamespace(publish_pair=publish),
                 'key':key,
                 'checkpoint':SimpleNamespace(RENEWAL_PREFIX=b'sandbox-renewal-v1:',complete=complete)}
        return modules,events
    def test_completes_only_after_pair_and_both_validations(self):
        modules,events=self.fixture()
        with patch.object(caller.os.path,'lexists',return_value=True), patch.object(caller,'lock_only',return_value=(1,2)), \
             patch.object(caller,'read_role',return_value=b'role'):
            caller.run(7,modules,authorize_completion=lambda *_:True)
        self.assertEqual(events,['pair','key','base verified','account verified','account verified','completed'])
    def test_successful_publish_does_not_clear_without_recovery_audit(self):
        modules,events=self.fixture()
        with patch.object(caller.os.path,'lexists',return_value=True), patch.object(caller,'lock_only',return_value=(1,2)):
            with self.assertRaises(ValueError): caller.run(7,modules)
        self.assertEqual(events,['pair','key'])
    def test_key_failure_keeps_pending(self):
        modules,events=self.fixture(key_fail=True)
        with patch.object(caller.os.path,'lexists',return_value=True), patch.object(caller,'lock_only',return_value=(1,2)):
            with self.assertRaises(ValueError): caller.run(7,modules,authorize_completion=lambda *_:True)
        self.assertEqual(events,['pair','key'])
    def test_rejects_shared_authority_role_before_publish(self):
        modules,events=self.fixture()
        original=modules['baseline'].read_private
        modules['baseline'].read_private=lambda path,limit: original(pathlib.Path('/config'),limit) if path==pathlib.Path('/key-config') else original(path,limit)
        with self.assertRaises(ValueError): caller.run(7,modules)
        self.assertEqual(events,[])
    def test_failure_never_completes_pending_operation(self):
        modules,events=self.fixture(fail=True)
        with patch.object(caller.os.path,'lexists',return_value=True), patch.object(caller,'lock_only',return_value=(1,2)):
            with self.assertRaises(ValueError): caller.run(7,modules)
        self.assertEqual(events,['pair'])
    def test_malformed_interrupted_nonce_is_rejected(self):
        modules,events=self.fixture()
        original=modules['baseline'].read_private
        modules['baseline'].read_private=lambda path,limit: b'sandbox-renewal-v1:invalid\n' if path.name=='operation.pending' else original(path,limit)
        with patch.object(caller.os.path,'lexists',return_value=True), patch.object(caller,'lock_only',return_value=(1,2)):
            with self.assertRaises(ValueError): caller.run(7,modules)
        self.assertEqual(events,[])


if __name__=='__main__': unittest.main()

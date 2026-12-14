import hashlib
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch

path=pathlib.Path(__file__).resolve().parents[1]/'getprio-sandbox-runtime-operator.py'
spec=importlib.util.spec_from_file_location('runtime_operator',path)
operator=importlib.util.module_from_spec(spec); spec.loader.exec_module(operator)


class RuntimeOperator(unittest.TestCase):
    def test_manifest_requires_matching_identity_and_unique_keys(self):
        provision={'release':'a'*40,'sourceDigest':'b'*64}
        value={**provision,'loginPassword':'x'*48}
        self.assertEqual(operator.runtime_manifest(json.dumps(value).encode(),provision),value)
        for raw in (json.dumps({**value,'release':'c'*40}).encode(),b'{"release":"a","release":"b"}'):
            with self.assertRaises(ValueError): operator.runtime_manifest(raw,provision)

    def test_verification_precedes_login_and_pending_is_retained(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-runtime-operator-') as tmp:
            root=pathlib.Path(tmp).resolve(); (root/'scripts').mkdir(); control=root/'control'; control.mkdir()
            lock=control/'writer.lock'; lock.touch(); marker=control/'operation.pending'; marker.write_bytes(b'pending')
            (control/'installation.complete').write_bytes(b'getprio-runtime-lock-v1\n')
            receipt_path=control/'provision-receipt.json'; receipt_path.write_bytes(b'fixture-receipt')
            runtime_path=control/'runtime-login.json'
            runtime_path.write_bytes(json.dumps({'release':'a'*40,'sourceDigest':'b'*64,'loginPassword':'x'*48}).encode())
            manifest=control/'credentials.json'; manifest.touch(); events=[]; published=[]
            provision={'release':'a'*40,'sourceDigest':'b'*64,'clusterMode':'separate','adminUrl':'postgres://synthetic', 'productionUrl':'postgres://synthetic'}
            receipt={'version':2,'runtimeId':'55','sandboxClusterFingerprint':'c'*64}
            @contextmanager
            def bridge(fd,identity):
                events.append('bridge-start')
                try: yield
                finally: events.append('bridge-stop')
            def read(p,*args,**kwargs):
                return b'machine' if str(p)=='/etc/machine-id' else pathlib.Path(p).read_bytes()
            helper=SimpleNamespace(LOCK=lock,MANIFEST=manifest,NODE=root/'node',NODE_SHA256='node',
                MACHINE_SHA256=hashlib.sha256(b'machine').hexdigest(),ancestors=lambda _:None,protected=lambda *a,**k:None,
                verify_lock=lambda _:(1,2,3,4),read_protected=read,file_sha256=lambda *_:'node',closure_digest=lambda:'b'*64,
                bridge_context=bridge,publish_receipt=lambda p,value:published.append(value))
            recovery=SimpleNamespace(load_helper=lambda:helper,load_manifest=lambda _:provision,
                parse_receipt=lambda *args:receipt,CHILD=root/'scripts/recovery.cjs')
            def run(args,**kwargs):
                self.assertNotIn('x'*48,' '.join(map(str,args)))
                if args[1]==str(recovery.CHILD): events.append('verify'); return SimpleNamespace(stdout=b'verified-hold')
                events.append('create'); return SimpleNamespace(stdout=b'{"loginRoleId":"88"}')
            with patch.object(operator,'ROOT',root), patch.object(operator,'RUNTIME_MANIFEST',runtime_path), \
                 patch.object(operator,'CHILD',root/'scripts/runtime.cjs'), patch.object(operator,'__file__',str(root/'scripts/getprio-sandbox-runtime-operator.py')), \
                 patch.object(operator,'load_recovery',return_value=recovery), patch.object(operator.os,'geteuid',return_value=0), \
                 patch.object(operator.sys,'flags',SimpleNamespace(isolated=1)), patch.object(operator.sys,'argv',['fixture','--writers-independently-frozen']), \
                 patch.object(operator.subprocess,'run',side_effect=run):
                self.assertEqual(operator.main(),75)
                self.assertEqual(events,['bridge-start','verify','create','bridge-stop'])
                self.assertTrue(marker.exists()); self.assertEqual(published[0]['loginRoleId'],'88')
                self.assertNotIn('x'*48,json.dumps(published))
                events.clear(); published.clear()
                with patch.object(operator.subprocess,'run',return_value=SimpleNamespace(stdout=b'invalid')):
                    with self.assertRaises(ValueError): operator.main()
                self.assertEqual(events,['bridge-start','bridge-stop']); self.assertFalse(published)
                self.assertTrue(marker.exists())
                events.clear()
                def changed_manifest(*args,**kwargs):
                    runtime_path.write_bytes(json.dumps({'release':'a'*40,'sourceDigest':'b'*64,'loginPassword':'y'*48}).encode('ascii'))
                    return SimpleNamespace(stdout=b'verified-hold')
                with patch.object(operator.subprocess,'run',side_effect=changed_manifest) as child:
                    with self.assertRaises(ValueError): operator.main()
                self.assertEqual(child.call_count,1)
                self.assertEqual(events,['bridge-start','bridge-stop']); self.assertFalse(published)


if __name__=='__main__': unittest.main()

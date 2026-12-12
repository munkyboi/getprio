import hashlib
import importlib.util
import json
import pathlib
import os
import tempfile
import subprocess
from unittest.mock import patch
import unittest
from contextlib import contextmanager
from types import SimpleNamespace

path = pathlib.Path(__file__).resolve().parents[1] / 'getprio-sandbox-recovery-operator.py'
spec = importlib.util.spec_from_file_location('recovery_operator', path)
operator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator)


class RecoveryReceipt(unittest.TestCase):
    def setUp(self):
        self.db = hashlib.sha256(b'1:2').hexdigest()
        self.role = hashlib.sha256(b'1:4').hexdigest()
        self.manifest = {'sourceDigest':'a'*64,'release':'b'*40}
        self.receipt = {'version':1,'release':'b'*40,'sourceDigest':'a'*64,
                        'productionDatabaseFingerprint':self.db,'productionRoleFingerprint':self.role,
                        'markerDev':3,'markerIno':4,'clusterId':'1','sandboxId':'3','ownerId':'5',
                        'runtimeId':'6','productionId':'2','productionRoleId':'4'}
        def evidence(data):
            value=json.loads(data)
            if value['sandboxId'] == value['productionId']: raise ValueError('Invalid fixture')
        self.helper = SimpleNamespace(PROD_DB=self.db,PROD_ROLE=self.role,validate_evidence=evidence)
    def encode(self, receipt): return json.dumps(receipt,separators=(',',':')).encode()
    def test_exact_receipt_matches_marker_and_manifest(self):
        self.assertEqual(operator.parse_receipt(self.encode(self.receipt),self.manifest,(1,2,3,4),self.helper),self.receipt)
    def test_partial_changed_duplicate_and_wrong_marker_refuse(self):
        raw=self.encode(self.receipt)
        for data in (raw[:-1], raw.replace(b'"version":1',b'"version":1,"version":1'),
                     self.encode(dict(self.receipt,markerIno=9)),self.encode(dict(self.receipt,sourceDigest='c'*64)),
                     self.encode(dict(self.receipt,sandboxId='2'))):
            with self.subTest(data=data):
                with self.assertRaises((ValueError,KeyError)): operator.parse_receipt(data,self.manifest,(1,2,3,4),self.helper)
    def test_noncanonical_receipt_and_boolean_identity_refuse(self):
        raw = json.dumps(self.receipt).encode()
        with self.assertRaises(ValueError): operator.parse_receipt(raw,self.manifest,(1,2,3,4),self.helper)
        raw = self.encode(dict(self.receipt,markerIno=True))
        with self.assertRaises(ValueError): operator.parse_receipt(raw,self.manifest,(1,2,3,True),self.helper)

    def test_separate_receipt_binds_both_cluster_ids_and_sandbox_pin(self):
        pin=hashlib.sha256(b'7').hexdigest()
        manifest={**self.manifest,'clusterMode':'separate','sandboxClusterFingerprint':pin}
        receipt={'version':2,'release':'b'*40,'sourceDigest':'a'*64,
                 'productionDatabaseFingerprint':self.db,'productionRoleFingerprint':self.role,'markerDev':3,'markerIno':4,
                 'sandboxClusterId':'7','productionClusterId':'1','sandboxId':'2','ownerId':'4','runtimeId':'6',
                 'productionId':'2','productionRoleId':'4','sandboxClusterFingerprint':pin}
        calls=[]
        def evidence(raw, mode, observed_pin): calls.append((json.loads(raw),mode,observed_pin))
        helper=SimpleNamespace(PROD_DB=self.db,PROD_ROLE=self.role,validate_evidence=evidence)
        self.assertEqual(operator.parse_receipt(self.encode(receipt),manifest,(1,2,3,4),helper),receipt)
        self.assertEqual((calls[0][1],calls[0][2]),('separate',pin))
        for invalid in (dict(receipt, sandboxClusterFingerprint='0'*64),dict(receipt,version=1),dict(receipt,markerIno=8)):
            encoded = self.encode(invalid)
            with self.assertRaises(ValueError): operator.parse_receipt(encoded,manifest,(1,2,3,4),helper)

    def test_pinned_helper_matches_merged_provision_operator(self):
        helper_path=path.parents[0]/'getprio-sandbox-provision-operator.py'
        self.assertEqual(hashlib.sha256(helper_path.read_bytes()).hexdigest(),operator.HELPER_HASH)

    def test_private_lock_receipt_and_child_always_hold(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-recovery-') as directory:
            root=pathlib.Path(directory).resolve(); (root/'scripts').mkdir(); lockdir=root/'lock'; lockdir.mkdir(); control=root/'control'; control.mkdir()
            lock=lockdir/'writer.lock'; lock.write_bytes(b''); marker=lockdir/'operation.pending'; marker.write_bytes(b'pending')
            manifest=control/'credentials.json'; receipt_file=control/'provision-receipt.json'
            config={**self.manifest,'adminUrl':'postgres://fixture:secret@127.0.0.1/postgres','productionUrl':'postgres://fixture:secret@127.0.0.1/production'}
            manifest.write_text(json.dumps(config)); receipt_file.write_bytes(self.encode(self.receipt))
            helper=SimpleNamespace(LOCK=lock,MANIFEST=manifest,NODE=root/'node',NODE_SHA256='node',MACHINE_SHA256=hashlib.sha256(b'machine').hexdigest(),
                PROD_DB=self.db,PROD_ROLE=self.role,validate_evidence=self.helper.validate_evidence,
                ancestors=lambda *_:None,protected=lambda *a,**k:None,verify_lock=lambda fd:(1,2,3,4),closure_digest=lambda:'a'*64,
                file_sha256=lambda *_:'node',read_protected=lambda p,*a,**k: b'machine' if str(p)=='/etc/machine-id' else b'getprio-runtime-lock-v1\n' if p.name=='installation.complete' else p.read_bytes())
            with patch.object(operator,'ROOT',root), patch.object(operator,'CHILD',root/'scripts/child.cjs'), patch.object(operator,'__file__',str(root/'scripts/getprio-sandbox-recovery-operator.py')), \
                 patch.object(operator,'load_helper',return_value=helper), patch.object(operator.os,'geteuid',return_value=0), \
                 patch.object(operator.sys,'flags',SimpleNamespace(isolated=1)), patch.object(operator.sys,'argv',['fixture','--writers-independently-frozen']), \
                 patch.object(operator.subprocess,'run',return_value=SimpleNamespace(stdout=b'verified-hold')) as child:
                self.assertEqual(operator.main(),75)
                self.assertTrue(marker.exists()); self.assertTrue(receipt_file.exists())
                self.assertNotIn('fixture:secret',' '.join(child.call_args.args[0]))
                self.assertIn(b'fixture:secret',child.call_args.kwargs['input'])
                events=[]
                @contextmanager
                def bridge(fd, identity):
                    events.append(('start',fd,identity))
                    try: yield
                    finally: events.append(('stop',fd,identity))
                helper.bridge_context = bridge
                separate_config = {**config, 'clusterMode':'separate', 'sandboxClusterFingerprint':'c'*64}
                manifest.write_bytes(json.dumps(separate_config).encode('ascii'))
                with patch.object(operator,'parse_receipt',return_value={'version':2}):
                    self.assertEqual(operator.main(),75)
                self.assertEqual([event[0] for event in events], ['start','stop'])
                events.clear()
                with patch.object(operator,'parse_receipt',return_value={'version':2}), \
                     patch.object(operator.subprocess,'run',side_effect=subprocess.TimeoutExpired('fixture',100)):
                    with self.assertRaises(subprocess.TimeoutExpired): operator.main()
                self.assertEqual([event[0] for event in events], ['start','stop'])
                manifest.write_bytes(json.dumps(config).encode('ascii'))
                with patch.object(operator.subprocess,'run',side_effect=subprocess.TimeoutExpired('fixture',100)):
                    with self.assertRaises(subprocess.TimeoutExpired): operator.main()
                self.assertTrue(marker.exists()); self.assertTrue(receipt_file.exists())
                with patch.object(operator.subprocess,'run',return_value=SimpleNamespace(stdout=b'unexpected')):
                    with self.assertRaises(ValueError): operator.main()
                self.assertTrue(marker.exists()); self.assertTrue(receipt_file.exists())
                receipt_file.write_bytes(self.encode(dict(self.receipt,markerIno=9)))
                with self.assertRaises(ValueError): operator.main()
                self.assertTrue(marker.exists())

if __name__ == '__main__': unittest.main()

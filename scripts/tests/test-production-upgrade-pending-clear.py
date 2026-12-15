import hashlib
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('pending_clear', ROOT/'production-upgrade-pending-clear.py')
m = importlib.util.module_from_spec(spec);spec.loader.exec_module(m)


class PendingTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory();self.root = pathlib.Path(self.temp.name).resolve();self.id = 'a'*24
        self.journal = self.root/('upgrade.'+self.id);self.journal.mkdir(mode=0o700)
        self.files = {'a.py':b'old a','b.cjs':b'old b'}
        self.hashes = {n:hashlib.sha256(v).hexdigest() for n,v in self.files.items()}
        baseline = b'[]';manifest = json.dumps({'names':list(self.files),'old':self.hashes,'oldBaseline':hashlib.sha256(baseline).hexdigest()},separators=(',',':')).encode()
        self.write(self.root/'operation.pending', b'Runtime operation requires quiescence verification after interruption.\n')
        self.write(self.root/'production-runtime-baseline.json',baseline);self.write(self.journal/'old-baseline',baseline)
        self.write(self.journal/'manifest.json',manifest);self.write(self.journal/'caller-anchor',hashlib.sha256(manifest).hexdigest().encode()+b'\n');self.write(self.journal/'recovered',b'verified\n')
        for name,data in self.files.items():self.write(self.root/name,data);self.write(self.journal/('old.'+name),data)
    def tearDown(self):self.temp.cleanup()
    def write(self,path,data):path.write_bytes(data);path.chmod(0o600)
    def run_clear(self,verify=lambda:True,boundary=lambda:True,identity=None):
        st=(self.root/'operation.pending').stat(); identity=identity or (st.st_dev,st.st_ino,st.st_ctime_ns)
        return m.reconcile(self.root,self.id,boundary,verify,expected_pending=identity,owner=os.getuid(),expected_old=self.hashes)
    def test_valid_recovered_operation_removes_only_pending(self):
        self.assertEqual(self.run_clear(),'cleared');self.assertFalse((self.root/'operation.pending').exists());self.assertTrue((self.journal/'recovered').is_file())
    def test_verification_failure_or_bad_evidence_retains_pending(self):
        with self.assertRaisesRegex(RuntimeError,'bad'):self.run_clear(verify=lambda:(_ for _ in ()).throw(RuntimeError('bad')))
        self.assertTrue((self.root/'operation.pending').exists())
        self.write(self.journal/'recovered',b'wrong')
        with self.assertRaises(ValueError):self.run_clear()
        self.assertTrue((self.root/'operation.pending').exists())
    def test_replaced_pending_or_extra_journal_refuses(self):
        def replace():
            (self.root/'operation.pending').unlink();self.write(self.root/'operation.pending',b'Runtime operation requires quiescence verification after interruption.\n')
            return True
        with self.assertRaisesRegex(ValueError,'changed'):self.run_clear(verify=replace)
        self.assertTrue((self.root/'operation.pending').exists())
        self.write(self.journal/'unexpected',b'x')
        with self.assertRaisesRegex(ValueError,'unexpected'):self.run_clear()
    def test_false_callbacks_refuse_before_marker_removal(self):
        with self.assertRaisesRegex(ValueError,'exclusive boundary'):self.run_clear(boundary=lambda:False)
        with self.assertRaisesRegex(ValueError,'recovery verification'):self.run_clear(verify=lambda:False)
        self.assertTrue((self.root/'operation.pending').exists())
    def test_wrong_pinned_marker_identity_refuses(self):
        with self.assertRaisesRegex(ValueError,'pending marker mismatch'):self.run_clear(identity=(1,2,3))
        self.assertTrue((self.root/'operation.pending').exists())
    def test_fsync_failure_after_unlink_is_uncertain(self):
        original=os.fsync;calls=[]
        def fail(fd):
            calls.append(fd)
            if len(calls)==7:raise OSError('injected final sync failure')
            return original(fd)
        with patch.object(m.os,'fsync',side_effect=fail):
            with self.assertRaises(OSError):self.run_clear()
        self.assertFalse((self.root/'operation.pending').exists());self.assertTrue((self.journal/'recovered').exists())

if __name__=='__main__':unittest.main()

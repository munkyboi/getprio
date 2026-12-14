import hashlib
import importlib.util
import json
import pathlib
import subprocess
import sys
import unittest

path=pathlib.Path(__file__).parents[1]/'getprio-sandbox-account-baseline-operator.py'
spec=importlib.util.spec_from_file_location('account_operator',path)
operator=importlib.util.module_from_spec(spec); spec.loader.exec_module(operator)


class TestAccountBaseline(unittest.TestCase):
    def test_direct_cli_is_held(self):
        result=subprocess.run([sys.executable,str(path),'--writers-independently-frozen','--existing-pending'],capture_output=True,check=False)
        self.assertNotEqual(result.returncode,0)
        self.assertIn(b'held',result.stderr)

    def test_validates_pinned_role_and_capped_expiry(self):
        base={'release':'a'*40,'productionClusterId':'1','expiresAt':5000}
        role={'version':1,'release':'a'*40,'roleId':'3','issuedAt':1000,'expiresAt':5000}
        fingerprint=hashlib.sha256(b'1:3').hexdigest()
        raw=json.dumps(role,separators=(',',':')).encode()
        operator.validate_account(raw,base,fingerprint,2000)
        for candidate in ({**role,'roleId':'4'},{**role,'expiresAt':5001},{**role,'version':True}):
            with self.assertRaises(ValueError):
                operator.validate_account(json.dumps(candidate,separators=(',',':')).encode(),base,fingerprint,2000)


if __name__=='__main__': unittest.main()

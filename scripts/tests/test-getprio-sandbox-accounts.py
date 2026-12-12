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

script=pathlib.Path(__file__).resolve().parents[1]/'getprio-sandbox-accounts.py'
spec=importlib.util.spec_from_file_location('sandbox_accounts',script)
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class Accounts(unittest.TestCase):
    def test_manifest_and_collision_refusals(self):
        value={'sourceDigest':'a'*64,'release':'b'*40,'groupaddSha256':'c'*64,'useraddSha256':'d'*64,'nologinSha256':'e'*64}
        self.assertEqual(module.parse_manifest(json.dumps(value)),value)
        with self.assertRaises(ValueError): module.parse_manifest('{"release":"a","release":"b"}')
        with patch.object(module.grp,'getgrnam',return_value=SimpleNamespace(gr_gid=8)):
            with self.assertRaises(ValueError): module.require_absent()

    def test_mocked_new_accounts_keep_pending_and_reject_duplicates(self):
        with tempfile.TemporaryDirectory(prefix='sandbox-accounts-') as directory:
            root=pathlib.Path(directory).resolve(); checkout=root/'checkout'; (checkout/'scripts').mkdir(parents=True)
            source=checkout/'scripts/getprio-sandbox-accounts.py'; source.write_text('# fixture')
            private=root/'private'; private.mkdir(); manifest_path=private/'accounts.json'; lock=root/'lock/writer.lock'; lock.parent.mkdir()
            marker=lock.parent/'operation.pending'; marker.write_bytes(b'pending')
            manifest={'sourceDigest':'a'*64,'release':'b'*40,'groupaddSha256':'c'*64,'useraddSha256':'c'*64,'nologinSha256':'c'*64}
            manifest_path.write_text(json.dumps(manifest)); groups={}; accounts={}; receipts=[]; calls=[]
            def getgroup(name):
                if name not in groups: raise KeyError(name)
                return SimpleNamespace(gr_gid=groups[name])
            def getuser(name):
                if name not in accounts: raise KeyError(name)
                return accounts[name]
            def run(args,**kwargs):
                calls.append(args)
                if args[0]==str(module.GROUPADD): groups[args[-1]]=1000+len(groups)
                else:
                    group=args[args.index('--gid')+1]; name=args[-1]
                    accounts[name]=SimpleNamespace(pw_uid=2000+len(accounts),pw_gid=groups[group],pw_name=name,pw_dir='/nonexistent',pw_shell=str(module.NOLOGIN))
                return SimpleNamespace(returncode=0)
            def read(path,limit,private=False):
                if str(path)=='/etc/machine-id': return b'machine'
                if str(path)=='/etc/shadow': return '\n'.join(f'{name}:!:0:0:99999:7:::' for name in accounts).encode()
                if path.name=='installation.complete': return b'getprio-runtime-lock-v1\n'
                return path.read_bytes()
            helper=SimpleNamespace(LOCK=lock,MACHINE_SHA256=hashlib.sha256(b'machine').hexdigest(),
                ancestors=lambda _:None,protected=lambda *a,**k:None,verify_lock=lambda _:(1,2,3,4),read_protected=read,
                file_sha256=lambda *_:'c'*64,closure_digest=lambda:'a'*64,publish_receipt=lambda p,data:receipts.append(data))
            with ExitStack() as stack:
                for key,val in {'ROOT':checkout,'MANIFEST':manifest_path,'__file__':str(source)}.items(): stack.enter_context(patch.object(module,key,val))
                stack.enter_context(patch.object(module,'bootstrap_guard',return_value=helper))
                stack.enter_context(patch.object(module.os,'geteuid',return_value=0))
                stack.enter_context(patch.object(module.sys,'argv',['fixture','--writers-independently-frozen']))
                stack.enter_context(patch.dict(os.environ,{'GETPRIO_RUNTIME_LOCK_FD':'7'}))
                stack.enter_context(patch.object(module.grp,'getgrnam',side_effect=getgroup))
                stack.enter_context(patch.object(module.grp,'getgrgid',side_effect=lambda gid:SimpleNamespace(gr_name=next(name for name,value in groups.items() if value==gid))))
                stack.enter_context(patch.object(module.pwd,'getpwnam',side_effect=getuser))
                stack.enter_context(patch.object(module.pwd,'getpwuid',side_effect=lambda uid:next(a for a in accounts.values() if a.pw_uid==uid)))
                stack.enter_context(patch.object(module.os,'getgrouplist',side_effect=lambda name,gid:[gid]))
                stack.enter_context(patch.object(module.subprocess,'run',side_effect=run))
                self.assertEqual(module.main(),75); self.assertEqual(len(calls),7); self.assertTrue(marker.exists())
                self.assertEqual(set(receipts[0]['groups']),set(module.GROUPS)); self.assertEqual(len(receipts[0]['users']),4)
                with self.assertRaises(ValueError): module.main()
                self.assertEqual(len(calls),7)

    def test_partial_failure_does_not_delete_existing_accounts(self):
        # Collision preflight must stop before invoking account-management tools.
        with patch.object(module.grp,'getgrnam',return_value=SimpleNamespace(gr_gid=8)), patch.object(module.subprocess,'run') as run:
            with self.assertRaises(ValueError): module.require_absent()
        run.assert_not_called()


if __name__=='__main__': unittest.main()

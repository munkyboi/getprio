import hashlib
import importlib.util
import json
import pathlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('dbsetup',pathlib.Path(__file__).parents[1]/'getprio-sandbox-db-setup.py')
setup=importlib.util.module_from_spec(spec); spec.loader.exec_module(setup)


class DatabaseSetupTest(unittest.TestCase):
    def fixture(self):
        account={'release':'a'*40,'sourceDigest':'b'*64,'users':{'getprio-sandbox-db':100},'groups':{'getprio-sandbox-db':200}}
        cluster={'release':'a'*40,'sourceDigest':'b'*64,'serviceUid':100,'serviceGid':200,'dataDev':3,'dataIno':4,
                 'clusterFingerprint':hashlib.sha256(b'123').hexdigest()}
        bootstrap=SimpleNamespace(receipt=lambda _helper,name,_identity:account if name=='accounts-receipt.json' else cluster)
        manifest={'release':'a'*40,'sourceDigest':'b'*64,'controldataSha256':'c'*64}
        helper=SimpleNamespace(closure_digest=lambda:'b'*64,read_protected=lambda *_args,**_kwargs:json.dumps(manifest).encode(),
                               file_sha256=lambda *_:'c'*64)
        info=SimpleNamespace(st_mode=0o40700,st_uid=100,st_gid=200,st_dev=3,st_ino=4)
        return bootstrap,helper,cluster,info
    def test_verifies_dedicated_data_and_cluster_identity(self):
        bootstrap,helper,cluster,info=self.fixture()
        with patch.object(setup.pwd,'getpwnam',return_value=SimpleNamespace(pw_uid=100,pw_gid=200)), \
             patch.object(setup.os,'lstat',return_value=info),patch.object(setup.os.path,'lexists',return_value=False), \
             patch.object(setup.subprocess,'run',return_value=SimpleNamespace(stdout=b'Database system identifier: 123\n')):
            self.assertEqual(setup.validate_receipts(bootstrap,helper,(1,2,3,4))[1],cluster)
            cluster['clusterFingerprint']='f'*64
            with self.assertRaises(ValueError): setup.validate_receipts(bootstrap,helper,(1,2,3,4))
    def test_rejects_wrong_data_inode_before_subprocess(self):
        bootstrap,helper,cluster,info=self.fixture();cluster['dataIno']=999
        with patch.object(setup.pwd,'getpwnam',return_value=SimpleNamespace(pw_uid=100,pw_gid=200)), \
             patch.object(setup.os,'lstat',return_value=info),patch.object(setup.os.path,'lexists',return_value=False), \
             patch.object(setup.subprocess,'run') as process:
            with self.assertRaises(ValueError): setup.validate_receipts(bootstrap,helper,(1,2,3,4))
            process.assert_not_called()

    def test_stages_only_database_unit_and_refuses_overwrite(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            source = root/'checkout/deploy/systemd/getprio-sandbox-db.service'
            source.parent.mkdir(parents=True); source.write_bytes(b'synthetic isolated unit')
            units = root/'units'; units.mkdir()
            production = units/'getprio-api.service'; production.write_bytes(b'production sentinel')
            helper = SimpleNamespace(verify_lock=lambda _: (1,2,3,4), ancestors=lambda _: None,
                                     file_sha256=lambda path, _: hashlib.sha256(path.read_bytes()).hexdigest())
            with patch.object(setup,'ROOT',root/'checkout'), patch.object(setup,'UNIT',units/'getprio-sandbox-db.service'), \
                 patch.object(setup,'UNIT_SHA',hashlib.sha256(source.read_bytes()).hexdigest()), \
                 patch.object(setup,'validate_receipts',return_value=('accounts','cluster','manifest')), \
                 patch.object(setup.os,'fstat',return_value=SimpleNamespace(st_uid=0,st_mode=0o40755)):
                setup.run(1, None, helper)
                self.assertEqual(production.read_bytes(), b'production sentinel')
                self.assertEqual(setup.UNIT.read_bytes(), source.read_bytes())
                self.assertEqual(setup.UNIT.stat().st_mode & 0o777, 0o600)
                with self.assertRaises(ValueError): setup.run(1, None, helper)
                self.assertEqual(production.read_bytes(), b'production sentinel')


if __name__=='__main__': unittest.main()

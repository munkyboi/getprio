import importlib.util
import hashlib
import json
import os
import pathlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('setup',pathlib.Path(__file__).parents[1]/'getprio-sandbox-service-setup.py')
setup=importlib.util.module_from_spec(spec); spec.loader.exec_module(setup)


class ServiceSetupTest(unittest.TestCase):
    def test_renewal_precedes_key_control_and_timer_is_in_target(self):
        root=pathlib.Path(__file__).parents[2]/'deploy/systemd'
        control=(root/'getprio-sandbox-control.service').read_text()
        target=(root/'getprio-sandbox.target').read_text()
        timer=(root/'getprio-sandbox-renewal.timer').read_text()
        self.assertIn('Requires=getprio-sandbox-renewal.service',control)
        self.assertIn('After=getprio-sandbox-renewal.service',control)
        self.assertIn('Wants=getprio-sandbox-renewal.timer',target)
        self.assertIn('OnUnitInactiveSec=5min',timer)

    def test_pins_match_repository_units_and_helper(self):
        root=pathlib.Path(__file__).parents[2]
        self.assertEqual(hashlib.sha256((root/'scripts/getprio-sandbox-baseline-operator.py').read_bytes()).hexdigest(),setup.HELPER_SHA256)
        for name,digest in setup.UNIT_HASHES.items():
            self.assertEqual(hashlib.sha256((root/'deploy/systemd'/name).read_bytes()).hexdigest(),digest)

    def manifest(self):
        api={name:(name+'x'*40) for name in setup.SECRET_KEYS}
        api.update({'DATABASE_URL':'postgres://getprio_sandbox_login:synthetic@127.0.0.1:55432/getprio_sandbox',
                    'SANDBOX_CONTROL_TOKEN':'t'*43})
        control={'SANDBOX_CONTROL_DATABASE_URL':'postgres://control:synthetic@127.0.0.1:5432/production',
                 'SANDBOX_CONTROL_TOKEN':'t'*43,'DEVELOPER_API_KEY_PEPPER':'p'*40}
        return {'release':'a'*40,'sourceDigest':'b'*64,'api':api,'control':control}
    def test_separates_control_credentials_and_encodes_environment(self):
        value,api,control=setup.parse_environment(json.dumps(self.manifest()).encode(),123)
        self.assertIn(b'SANDBOX_ISOLATED_RUNTIME="true"',api)
        self.assertIn(b'SANDBOX_CONTROL_GROUP_ID="123"',control)
        self.assertIn(b'SANDBOX_CONTROL_RELEASE="' + b'a'*40 + b'"',control)
        self.assertNotIn(value['control']['SANDBOX_CONTROL_DATABASE_URL'].encode(),api)
        self.assertNotIn(value['control']['DEVELOPER_API_KEY_PEPPER'].encode(),api)
    def test_rejects_wrong_target_shared_secret_and_injection(self):
        for mutate in (lambda v:v['api'].__setitem__('DATABASE_URL','postgres://user:pass@127.0.0.1:5432/production'),
                       lambda v:v['control'].__setitem__('DEVELOPER_API_KEY_PEPPER',v['api']['JWT_SECRET']),
                       lambda v:v['api'].__setitem__('JWT_SECRET','x'*40+'\nEVIL=yes'),
                       lambda v:v['control'].__setitem__('SANDBOX_CONTROL_TOKEN','wrong')):
            value=self.manifest();mutate(value); raw=json.dumps(value).encode()
            with self.assertRaises(ValueError): setup.parse_environment(raw,123)
    def test_existing_destination_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            path=pathlib.Path(directory)/'sandbox-api.env';path.write_bytes(b'prior')
            # Exercise O_EXCL independent of root-owned destination policy.
            real=setup.os.fstat
            def current(fd):
                item=real(fd)
                return type('Stat',(),{'st_uid':0,'st_mode':item.st_mode})()
            with patch.object(setup.os,'fstat',side_effect=current):
                with self.assertRaises(FileExistsError): setup.write_new(directory,'sandbox-api.env',b'new',0o600)
            self.assertEqual(path.read_bytes(),b'prior')
    def test_key_directory_is_private_and_new_only(self):
        with tempfile.TemporaryDirectory() as directory:
            real=setup.os.fstat
            def current(fd):
                item=real(fd)
                return SimpleNamespace(st_uid=0,st_gid=123,st_mode=item.st_mode)
            with patch.object(setup,'ENVIRONMENT',pathlib.Path(directory)), patch.object(setup.os,'fstat',side_effect=current), \
                 patch.object(setup.os,'fchown'):
                setup.create_key_directory(123)
                path=pathlib.Path(directory)/'sandbox-key-authority'
                self.assertEqual(path.stat().st_mode&0o777,0o750)
                with self.assertRaises(FileExistsError): setup.create_key_directory(123)
    def test_partial_write_stops_and_never_clears_pending(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory); unit=root/'deploy/systemd'; unit.mkdir(parents=True)
            names=[setup.DB_UNIT,'one.service','two.service']; contents={name:name.encode() for name in names}
            for name,data in contents.items(): (unit/name).write_bytes(data)
            hashes={name:hashlib.sha256(data).hexdigest() for name,data in contents.items()}
            (root/setup.DB_UNIT).write_bytes(contents[setup.DB_UNIT])
            value=self.manifest(); raw=json.dumps(value).encode(); credentials={'release':value['release'],'sourceDigest':value['sourceDigest']}
            bridge=SimpleNamespace(verify_lock=lambda _:(1,2,3,4)); linked=({},b'provision',b'accounts',b'runtime',123)
            helper=SimpleNamespace(CREDENTIALS=root/'credentials',RECOVERY_HELPER='r',RECOVERY_HELPER_SHA256='h',
                load_bridge_helper=lambda:bridge,load_pinned_helper=lambda *_:None,
                read_private=lambda path,_:raw if path==root/'manifest' else json.dumps(credentials).encode(),
                linked_receipts=lambda *_:linked,closure_digest=lambda:value['sourceDigest'],ancestors=lambda _:None,
                pinned_file_digest=lambda path:hashlib.sha256(path.read_bytes()).hexdigest())
            for failure in range(len(names)-1+2):
                calls=[]
                def write(_directory,name,_data,_mode):
                    if len(calls)==failure: raise OSError('synthetic interruption')
                    calls.append(name)
                with patch.object(setup,'ROOT',root),patch.object(setup,'MANIFEST',root/'manifest'), \
                     patch.object(setup,'UNITS',root),patch.object(setup,'ENVIRONMENT',root), \
                     patch.object(setup,'UNIT_HASHES',hashes),patch.object(setup,'validate_accounts'), \
                     patch.object(setup,'write_new',side_effect=write),patch.object(setup.os,'unlink') as unlink:
                    with self.assertRaises(OSError): setup.run(7,helper)
                    self.assertEqual(len(calls),failure); unlink.assert_not_called()


if __name__=='__main__': unittest.main()

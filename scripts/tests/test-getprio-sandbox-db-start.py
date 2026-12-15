import importlib.util
import pathlib
import unittest
import json
import hashlib
import sys
import subprocess
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('start', pathlib.Path(__file__).parents[1]/'getprio-sandbox-db-start.py')
start = importlib.util.module_from_spec(spec); spec.loader.exec_module(start)


def properties():
    value = dict.fromkeys(start.EMPTY_PROPERTIES, '')
    value.update({'Id':start.UNIT, 'Names':start.UNIT, 'FragmentPath':start.FRAGMENT, 'LoadState':'loaded',
                  'ActiveState':'inactive', 'SubState':'dead', 'MainPID':'0', 'User':'getprio-sandbox-db',
                  'Group':'getprio-sandbox-db', 'PrivateNetwork':'yes', 'NeedDaemonReload':'no',
                  'Type':'simple', 'Restart':'on-failure', 'PrivateTmp':'yes', 'NoNewPrivileges':'yes',
                  'ProtectSystem':'strict', 'ProtectHome':'yes', 'ProtectProc':'invisible', 'ProcSubset':'pid',
                  'TemporaryFileSystem':'/run:ro', 'BindPaths':'/run/getprio-sandbox-db:/run/getprio-sandbox-db:rbind',
                  'ReadWritePaths':'/var/lib/getprio-sandbox/postgres',
                  'InaccessiblePaths':'-/var/www/getprio -/etc/getprio/sandbox-api.env -/etc/getprio/sandbox-control.env',
                  'RuntimeDirectory':'getprio-sandbox-db', 'RuntimeDirectoryMode':'0700',
                  'PartOf':'getprio-sandbox.target', 'TriggeredBy':'', 'Job':'',
                  'Requires':'sysinit.target system.slice -.mount', 'Wants':'-.mount tmp.mount',
                  'ExecStart':'{ path=/usr/lib/postgresql/16/bin/postgres ; argv[]='+start.COMMAND+' ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }'})
    return value


class UnitPreflightTest(unittest.TestCase):
    def test_pinned_setup_matches_checkout(self):
        setup=pathlib.Path(__file__).parents[1]/'getprio-sandbox-db-setup.py'
        self.assertEqual(hashlib.sha256(setup.read_bytes()).hexdigest(),start.SETUP_SHA)

    def test_rejects_duplicate_unexpected_and_missing_properties(self):
        for text in ('Id=a\nId=b', 'Unexpected=x', ''):
            with self.assertRaises(ValueError): start.parse_properties(text, {'Id'})

    def test_accepts_exact_effective_unit(self):
        self.assertTrue(start.verify_loaded_unit(properties()))
        unit=properties()
        for key in start.OPTIONAL_EMPTY: del unit[key]
        self.assertTrue(start.verify_loaded_unit(unit))

    def test_rejects_override_and_production_dependency(self):
        for key,value in [('DropInPaths','/etc/systemd/system/override.conf'), ('Wants','getprio-api.service'),
                          ('Requires','sysinit.target system.slice getprio-api.service'), ('PrivateNetwork','no'),
                          ('NeedDaemonReload','yes'), ('ExecStart','/usr/bin/false')]:
            unit=properties();unit[key]=value
            with self.assertRaises(ValueError): start.verify_loaded_unit(unit)

    def test_requires_dependencies_already_active(self):
        units={name:{'Id':name,'LoadState':'loaded','ActiveState':'active','Job':''} for name in start.DEPENDENCIES}
        self.assertTrue(start.verify_dependencies(units))
        units['tmp.mount']['ActiveState']='inactive'
        with self.assertRaises(ValueError): start.verify_dependencies(units)
        units['tmp.mount']['LoadState']='not-found'
        self.assertTrue(start.verify_dependencies(units))

    def test_bounded_command_rejects_excess_output(self):
        with self.assertRaises(ValueError):
            start.command([sys.executable,'-c','print("x" * 70000)'])

    def test_leading_dash_unit_is_passed_after_option_terminator(self):
        calls=[]
        def run(arguments):
            calls.append(arguments)
            return 'Id=-.mount\n'
        self.assertEqual(start.show('-.mount',{'Id'},run),{'Id':'-.mount'})
        self.assertEqual(calls[0][-2:],['--','-.mount'])

    def test_network_rejects_extra_interface(self):
        def run(arguments):
            self.assertEqual(arguments[4],'/usr/bin/ip')
            if 'link' in arguments: return json.dumps([{'ifname':'lo','flags':['UP']},{'ifname':'eth0','flags':['UP']}])
            raise AssertionError('unexpected network query')
        with self.assertRaises(ValueError): start.verify_network(123,run)

    def test_starts_only_named_sandbox_unit_and_rechecks(self):
        identity=(1,2,3,4); account={'users':{'getprio-sandbox-db':42},'groups':{'getprio-sandbox-db':43}}
        cluster={'clusterFingerprint':'a'*64}; manifest=b'manifest'; calls=[]
        setup=SimpleNamespace(UNIT_SHA='digest',validate_receipts=lambda *_:(account,cluster,manifest))
        helper=SimpleNamespace(verify_lock=lambda _:identity,ancestors=lambda _:None,file_sha256=lambda *_:'digest')
        active={'Id':start.UNIT,'LoadState':'loaded','ActiveState':'active','SubState':'running',
                'MainPID':'123','InvocationID':'a'*32,'Job':''}
        def show(name,fields,_run):
            if name==start.UNIT: return active if 'InvocationID' in fields else properties()
            return {'Id':name,'LoadState':'loaded','ActiveState':'active','Job':''}
        def run(command,timeout=15): calls.append(command); return ''
        with patch.object(start,'show',side_effect=show),patch.object(start,'verify_process') as verify, \
             patch.object(start.os,'pidfd_open',return_value=99,create=True),patch.object(start.os,'close'), \
             patch.object(start,'process_start',return_value='12345'),patch.object(start,'verify_pid'):
            start.run_locked(7,setup,None,helper,run)
        self.assertEqual(calls[0],['/usr/bin/systemctl','start','--job-mode=fail',start.UNIT])
        self.assertEqual(len(calls),2)
        verify.assert_called_once()

    def test_changed_unit_is_rejected_before_start(self):
        calls=[]; unit=properties();unit['Wants']='getprio-api.service'
        setup=SimpleNamespace(UNIT_SHA='digest',validate_receipts=lambda *_:({}, {}, b'manifest'))
        helper=SimpleNamespace(verify_lock=lambda _:(1,2,3,4),ancestors=lambda _:None,file_sha256=lambda *_:'digest')
        with patch.object(start,'show',return_value=unit):
            with self.assertRaises(ValueError): start.run_locked(7,setup,None,helper,lambda *a,**k:calls.append(a))
        self.assertEqual(calls,[])

    def test_start_timeout_does_not_stop_or_retry(self):
        calls=[]
        setup=SimpleNamespace(UNIT_SHA='digest',validate_receipts=lambda *_:({}, {}, b'manifest'))
        helper=SimpleNamespace(verify_lock=lambda _:(1,2,3,4),ancestors=lambda _:None,file_sha256=lambda *_:'digest')
        def show(name,fields,_run):
            if name==start.UNIT: return properties()
            return {'Id':name,'LoadState':'loaded','ActiveState':'active','Job':''}
        def run(command,timeout=15):
            calls.append(command)
            raise subprocess.TimeoutExpired(command,timeout)
        with patch.object(start,'show',side_effect=show):
            with self.assertRaises(subprocess.TimeoutExpired): start.run_locked(7,setup,None,helper,run)
        self.assertEqual(calls,[['/usr/bin/systemctl','start','--job-mode=fail',start.UNIT]])


if __name__ == '__main__': unittest.main()

import importlib.util
import pathlib
import unittest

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
                  'PartOf':'getprio-sandbox.target', 'TriggeredBy':'',
                  'Requires':'sysinit.target system.slice -.mount', 'Wants':'-.mount tmp.mount',
                  'ExecStart':'{ path=/usr/lib/postgresql/16/bin/postgres ; argv[]='+start.COMMAND+' ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }'})
    return value


class UnitPreflightTest(unittest.TestCase):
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
        units={name:{'Id':name,'LoadState':'loaded','ActiveState':'active'} for name in start.DEPENDENCIES}
        self.assertTrue(start.verify_dependencies(units))
        units['tmp.mount']['ActiveState']='inactive'
        with self.assertRaises(ValueError): start.verify_dependencies(units)
        units['tmp.mount']['LoadState']='not-found'
        self.assertTrue(start.verify_dependencies(units))


if __name__ == '__main__': unittest.main()

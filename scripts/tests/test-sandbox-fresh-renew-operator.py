import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

spec = importlib.util.spec_from_file_location('fresh_operator', pathlib.Path(__file__).parents[1] / 'sandbox-fresh-renew-operator.py')
operator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator)


class OperatorMeasurement(unittest.TestCase):
    def invoke(self, source):
        with tempfile.TemporaryDirectory() as root:
            directory = pathlib.Path(root) / 'scripts'
            directory.mkdir()
            script = directory / 'sandbox-fresh-measure.cjs'
            script.write_text(source)
            actual_popen = subprocess.Popen; processes = []
            def local_child(args, **kwargs):
                child = actual_popen([sys.executable, str(script)], **kwargs)
                processes.append(child)
                return child
            with mock.patch.object(operator, 'ROOT', pathlib.Path(root)), mock.patch.object(operator.subprocess, 'Popen', side_effect=local_child):
                try:
                    return operator.bounded_measurement({'secret': 'not-logged'})
                finally:
                    for child in processes:
                        if child.poll() is None: child.kill()
                        child.wait(timeout=3)

    def test_successful_bounded_measurement(self):
        self.assertEqual(self.invoke('import json,sys\njson.load(sys.stdin)\nprint(json.dumps({"base":"b","key":"k"}))\n'),
                         {'base': 'b', 'key': 'k'})

    def test_rejects_oversized_output(self):
        with self.assertRaisesRegex(ValueError, 'too large'):
            self.invoke('import sys\nsys.stdin.read()\nprint("x" * 30000)\n')

    def test_rejects_oversized_private_input_before_process_start(self):
        with mock.patch.object(operator.subprocess, 'Popen') as popen:
            with self.assertRaisesRegex(ValueError, 'input too large'):
                operator.bounded_measurement({'secret': 'x' * 20000})
            popen.assert_not_called()


class DatabaseServiceIdentity(unittest.TestCase):
    def test_rejects_host_network_namespace(self):
        def read_text(path, **kwargs):
            name = str(path)
            if name.endswith('/cgroup'): return '0::/system.slice/getprio-sandbox-db.service\n'
            if name.endswith('/stat'): return '123 (postgres) ' + ' '.join(['S'] + ['0'] * 18 + ['1234'])
            raise AssertionError(name)
        def get_stat(path):
            name = str(path)
            if name == '/proc/123': return SimpleNamespace(st_uid=123)
            if name == '/proc/123/ns/net': return SimpleNamespace(st_dev=1, st_ino=2)
            if name == '/proc/1/ns/net': return SimpleNamespace(st_dev=1, st_ino=2)
            raise AssertionError(name)
        with mock.patch.object(operator, 'show_unit', return_value='123'), \
             mock.patch.object(operator.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=123)), \
             mock.patch.object(operator.os, 'stat', side_effect=get_stat), \
             mock.patch.object(operator.os.path, 'realpath', return_value='/usr/lib/postgresql/16/bin/postgres'), \
             mock.patch.object(pathlib.Path, 'read_text', read_text):
            with self.assertRaisesRegex(ValueError, 'network not isolated'):
                operator.service_identity()


if __name__ == '__main__':
    unittest.main()

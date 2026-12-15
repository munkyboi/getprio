import base64
import importlib.util
import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('upgrade_loader', ROOT / 'production-launcher-upgrade-loader.py')
loader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(loader)


def payload():
    files = {}
    for name in loader.SUPPLIED:
        filename = {'caller': 'production-launcher-upgrade-command.cjs', 'primitive': 'production-launcher-upgrade.cjs'}.get(name, name)
        files[name] = base64.b64encode((ROOT / filename).read_bytes()).decode('ascii')
    return {'id': 'a' * 24, 'mode': 'upgrade', 'files': files}


class LoaderTest(unittest.TestCase):
    def test_fixed_payload_and_recovery_modes(self):
        value = payload()
        for mode in ('upgrade', 'recover', 'complete'):
            value['mode'] = mode
            self.assertEqual(loader.validate_payload(json.dumps(value).encode())['mode'], mode)

    def test_tampered_missing_and_extra_files_refuse(self):
        value = payload(); value['files']['caller'] = base64.b64encode(b'foreign').decode()
        with self.assertRaises(ValueError): loader.validate_payload(json.dumps(value).encode())
        value = payload(); del value['files']['caller']
        with self.assertRaises(ValueError): loader.validate_payload(json.dumps(value).encode())
        value = payload(); value['files']['foreign'] = ''
        with self.assertRaises(ValueError): loader.validate_payload(json.dumps(value).encode())

    def test_duplicate_keys_and_invalid_id_refuse(self):
        with self.assertRaises(ValueError): loader.validate_payload(b'{"id":"a","id":"b"}')
        value = payload(); value['id'] = 'x' * 24
        with self.assertRaises(ValueError): loader.validate_payload(json.dumps(value).encode())

    def test_child_timeout_and_exited_leader_are_uncertain(self):
        import os
        import shutil
        node = shutil.which('node')
        if not node: self.skipTest('node unavailable')
        fd = os.open('/dev/null', os.O_RDONLY)
        try:
            with self.assertRaises(TimeoutError):
                loader.run_node(b'', fd, node=node, source='setTimeout(()=>{},5000)', timeout=0.1)
            # An exiting leader with a surviving same-group child must refuse.
            code = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},300)'],{stdio:'ignore'}).unref()"
            with self.assertRaises(RuntimeError): loader.run_node(b'', fd, node=node, source=code, timeout=5)
        finally: os.close(fd)

    def test_success_discards_unbounded_output(self):
        import os
        import shutil
        node = shutil.which('node')
        if not node: self.skipTest('node unavailable')
        fd = os.open('/dev/null', os.O_RDONLY)
        try: loader.run_node(b'', fd, node=node, source="process.stdout.write('x'.repeat(1000000))", timeout=5)
        finally: os.close(fd)

    def test_communication_error_terminates_owned_group(self):
        from unittest.mock import MagicMock, patch
        child = MagicMock(); child.pid = 12345; child.returncode = None
        child.communicate.side_effect = [OSError('broken'), (None, None)]
        with patch.object(loader.subprocess, 'Popen', return_value=child), patch.object(loader.os, 'killpg') as kill:
            with self.assertRaisesRegex(RuntimeError, 'interrupted'): loader.run_node(b'', 3)
        kill.assert_called_once_with(12345, loader.signal.SIGKILL)
        self.assertEqual(child.communicate.call_count, 2)

    def test_cli_is_held(self):
        import subprocess
        result = subprocess.run(['/usr/bin/python3', str(ROOT / 'production-launcher-upgrade-loader.py')], input=b'', stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'not enabled', result.stderr)

if __name__ == '__main__': unittest.main()

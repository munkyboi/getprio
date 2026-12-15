import ast
import base64
import importlib.util
import json
import pathlib
import shlex
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('upgrade_delivery', ROOT / 'production-upgrade-delivery.py')
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


def unpack(command):
    expression = shlex.split(command)[4]
    node = ast.parse(expression)
    encoded = next(item.args[0].value for item in ast.walk(node) if isinstance(item, ast.Call) and isinstance(item.func, ast.Attribute) and item.func.attr == 'b64decode')
    return base64.b64decode(encoded).decode('ascii')


class DeliveryTest(unittest.TestCase):
    def test_fixed_payload_and_lock_paths(self):
        for mode in ('upgrade', 'recover', 'complete'):
            delivery, loader, payload = module.prepare('a'*24, mode)
            value = json.loads(payload)
            self.assertEqual(value['mode'], mode)
            remote = unpack(module.generate(delivery, loader, mode))
            compile(remote, '<remote>', 'exec')
            self.assertIn(module.OLD_INSTALLER, remote)
            self.assertNotIn(module.CURRENT_INSTALLER, remote)
            if mode == 'upgrade':
                self.assertIn("str(lock/'getprio-runtime-lock.py')", remote)
                self.assertNotIn('with_pending_lock', remote)
            else:
                self.assertIn('m.with_pending_lock(lock,action)', remote)
                self.assertIn(module.OLD_HELPER, remote)
                self.assertIn(module.NEW_HELPER, remote)
                self.assertNotIn(delivery.LOCKED_INSTALL_EXEC, remote)

    def test_invalid_inputs_refuse(self):
        with self.assertRaises(ValueError): module.prepare('x'*24, 'upgrade')
        with self.assertRaises(ValueError): module.prepare('a'*24, 'other')
        delivery, loader, _ = module.prepare('a'*24, 'upgrade')
        with self.assertRaises(ValueError): module.generate(delivery, loader, 'other')

    def test_bounded_local_transport_output_and_timeout(self):
        import subprocess
        options = {'stdout': subprocess.PIPE, 'stderr': subprocess.DEVNULL, 'check': True, 'env': {'PATH': '/usr/bin:/bin'}}
        result = module.bounded_runner(['/usr/bin/python3', '-c', "print('ok')"], timeout=5, **options)
        self.assertEqual(result.stdout, b'ok\n')
        with self.assertRaises(ValueError):
            module.bounded_runner(['/usr/bin/python3', '-c', "print('x'*5000)"], timeout=5, **options)
        with self.assertRaises((TimeoutError, subprocess.TimeoutExpired)):
            module.bounded_runner(['/usr/bin/python3', '-c', 'import time;time.sleep(5)'], timeout=0.1, **options)

    def test_cli_held(self):
        import subprocess
        result = subprocess.run(['/usr/bin/python3', str(ROOT/'production-upgrade-delivery.py')], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'remains held', result.stderr)

if __name__ == '__main__': unittest.main()

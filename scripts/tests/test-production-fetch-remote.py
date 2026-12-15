import base64
import importlib.util
import pathlib
import re
import shlex
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('fetch_remote', ROOT / 'production-fetch-remote.py')
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
ARGS = ['a' * 24, 'b' * 40, 'c' * 64, '1024', 'd' * 64]


class RemoteTests(unittest.TestCase):
    def test_command_contains_locked_verified_dispatch(self):
        command = module.generate(ARGS)
        argv = shlex.split(command); self.assertEqual(argv[:4], ['exec', '/usr/bin/python3', '-I', '-c'])
        encoded = re.search(r"b64decode\('([^']+)'\)", argv[4]).group(1)
        outer = base64.b64decode(encoded).decode('ascii')
        self.assertIn('getprio-runtime-lock.py', outer)
        self.assertIn("'--lock-file'", outer)
        self.assertIn('production-host-install.py', outer)
        self.assertIn('production-fetch-release.py', outer)
        self.assertIn(repr(ARGS), outer)

    def test_invalid_request_rejected(self):
        for args in (ARGS[:-1], ['x'] + ARGS[1:], ARGS[:3] + ['0'] + ARGS[4:], ARGS[:3] + ['1١'] + ARGS[4:], ARGS[:3] + ['536870913'] + ARGS[4:]):
            with self.assertRaisesRegex(ValueError, 'invalid request'): module.generate(args)

    def test_program_tamper_rejected(self):
        with tempfile.TemporaryDirectory() as raw:
            directory = pathlib.Path(raw)
            for name in ('production-host-delivery.py', 'production-source-bootstrap.py', 'production-fetch-release.py'):
                (directory / name).write_bytes((ROOT / name).read_bytes())
            (directory / 'production-fetch-release.py').write_text('tampered')
            with self.assertRaisesRegex(ValueError, 'program mismatch'): module.generate(ARGS, directory)


if __name__ == '__main__': unittest.main()

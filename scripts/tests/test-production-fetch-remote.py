import base64
import importlib.util
import hashlib
import os
import stat
from unittest import mock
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
    def test_release_only_installer_compatibility_is_exact_and_nonexecuting(self):
        current, previous = b'synthetic-current', b'synthetic-previous'
        with mock.patch.object(module, 'STAGED_INSTALLER_CURRENT', hashlib.sha256(current).hexdigest()), \
             mock.patch.object(module, 'STAGED_INSTALLER_PREVIOUS', hashlib.sha256(previous).hexdigest()):
            template = "verified(stage/'production-host-install.py','" + module.STAGED_INSTALLER_CURRENT + "',4194304)"
            code = module.release_bootstrap(template).replace('installer_info.st_uid != 0', 'installer_info.st_uid != os.getuid()')
            with tempfile.TemporaryDirectory() as raw:
                stage = pathlib.Path(raw); installer = stage / 'production-host-install.py'
                for data in (current, previous):
                    installer.write_bytes(data); installer.chmod(0o600)
                    exec(code, {'stage': stage, 'os': os, 'stat': stat, 'hashlib': hashlib})
                installer.write_bytes(b'foreign')
                with self.assertRaisesRegex(ValueError, 'installer mismatch'):
                    exec(code, {'stage': stage, 'os': os, 'stat': stat, 'hashlib': hashlib})
                installer.unlink(); installer.symlink_to(stage / 'missing')
                with self.assertRaises(OSError):
                    exec(code, {'stage': stage, 'os': os, 'stat': stat, 'hashlib': hashlib})
            with self.assertRaisesRegex(ValueError, 'pin mismatch'): module.release_bootstrap('changed template')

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

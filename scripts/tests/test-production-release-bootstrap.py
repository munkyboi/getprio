import hashlib
import importlib.util
import os
import pathlib
import tempfile
import unittest
from unittest import mock

MODULE = pathlib.Path(__file__).resolve().parents[1] / 'production-release-bootstrap.py'
spec = importlib.util.spec_from_file_location('release_bootstrap', MODULE)
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


class BootstrapTests(unittest.TestCase):
    def test_program_chain_refuses_changed_missing_duplicate_and_symlink(self):
        with tempfile.TemporaryDirectory(prefix='release-bootstrap-') as temporary:
            directory = pathlib.Path(temporary)
            file = directory / 'fixture.cjs'; file.write_bytes(b'synthetic'); file.chmod(0o600)
            record = {'path': str(file), 'type': 'file', 'links': 1, 'size': 9, 'mode': 0o600,
                      'sha256': hashlib.sha256(b'synthetic').hexdigest()}
            with mock.patch.object(bootstrap, 'PROGRAMS', ('fixture.cjs',)):
                bootstrap.verify_programs(directory, [record], os.geteuid())
                with self.assertRaisesRegex(ValueError, 'not attested'):
                    bootstrap.verify_programs(directory, [], os.geteuid())
                with self.assertRaisesRegex(ValueError, 'not attested'):
                    bootstrap.verify_programs(directory, [record, record], os.geteuid())
                file.write_bytes(b'tampered!')
                with self.assertRaisesRegex(ValueError, 'changed'):
                    bootstrap.verify_programs(directory, [record], os.geteuid())
                file.unlink(); file.symlink_to('/dev/null')
                with self.assertRaises(OSError):
                    bootstrap.verify_programs(directory, [record], os.geteuid())


if __name__ == '__main__':
    unittest.main()

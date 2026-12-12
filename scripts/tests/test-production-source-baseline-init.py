import importlib.util
import json
import os
import pathlib
import stat
import tempfile
import unittest
from unittest import mock

MODULE = pathlib.Path(__file__).resolve().parents[1] / 'production-source-baseline-init.py'
spec = importlib.util.spec_from_file_location('baseline_init', MODULE)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class BaselineTests(unittest.TestCase):
    def test_initializes_only_after_verification_and_never_overwrites(self):
        with tempfile.TemporaryDirectory(prefix='source-baseline-') as raw:
            directory = pathlib.Path(raw).resolve(); commit = 'a' * 40; events = []
            module.initialize(directory, commit, lambda value: events.append(value), os.geteuid())
            file = directory / 'production-source-baseline.json'
            self.assertEqual(events, [commit]); self.assertEqual(json.loads(file.read_text()), {'commit': commit})
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
            with self.assertRaises(FileExistsError): module.initialize(directory, 'b' * 40, lambda _: None, os.geteuid())
            self.assertEqual(json.loads(file.read_text()), {'commit': commit})

    def test_invalid_or_unverified_source_never_creates_baseline(self):
        with tempfile.TemporaryDirectory(prefix='source-baseline-') as raw:
            directory = pathlib.Path(raw).resolve(); file = directory / 'production-source-baseline.json'
            with self.assertRaises(ValueError): module.initialize(directory, 'bad', lambda _: None, os.geteuid())
            def reject(_): raise ValueError('source mismatch')
            with self.assertRaisesRegex(ValueError, 'source mismatch'): module.initialize(directory, 'a' * 40, reject, os.geteuid())
            self.assertFalse(file.exists())
            directory.chmod(0o755)
            with self.assertRaisesRegex(ValueError, 'unsafe'): module.initialize(directory, 'a' * 40, lambda _: None, os.geteuid())

    def test_partial_write_is_retained_and_cannot_be_overwritten(self):
        with tempfile.TemporaryDirectory(prefix='source-baseline-') as raw:
            directory = pathlib.Path(raw).resolve(); file = directory / 'production-source-baseline.json'
            original = module.os.write; calls = 0
            def fail_after_partial(fd, data):
                nonlocal calls
                calls += 1
                if calls == 1: return original(fd, data[:5])
                raise OSError('synthetic interruption')
            with mock.patch.object(module.os, 'write', side_effect=fail_after_partial):
                with self.assertRaisesRegex(OSError, 'synthetic interruption'):
                    module.initialize(directory, 'a' * 40, lambda _: None, os.geteuid())
            self.assertEqual(file.read_bytes(), b'{"com')
            with self.assertRaises(FileExistsError): module.initialize(directory, 'a' * 40, lambda _: None, os.geteuid())


if __name__ == '__main__': unittest.main()

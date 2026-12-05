import importlib.util
import pathlib
import unittest
from unittest.mock import patch

file = pathlib.Path(__file__).resolve().parents[1] / 'sandbox-baseline-supervisor.py'
spec = importlib.util.spec_from_file_location('sandbox_supervisor', file)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def manifest():
    return {'pythonPath': '/trusted/python', 'pythonSha256': 'a' * 64, 'nodePath': '/trusted/node', 'nodeSha256': 'b' * 64, 'lockSha256': 'c' * 64, 'producerSha256': 'd' * 64, 'release': 'e' * 40}


class SupervisorTest(unittest.TestCase):
    def test_fixed_lock_and_producer_and_minimal_environment(self):
        pins = []
        with patch.object(module, 'secure_read_manifest', return_value=manifest()), patch.object(module, 'verify_pin', side_effect=lambda *a, **kw: pins.append((a, kw))):
            args, env = module.command()
        self.assertEqual(args, ['/trusted/python', '-I', module.LOCK_TOOL, '--lock-file', module.LOCK, '--', '/trusted/node', module.PRODUCER])
        self.assertEqual(set(env), {'PATH', 'NODE_ENV', 'GETPRIO_RELEASE_SHA'})
        self.assertEqual(len(pins), 4)

    def test_invalid_release_or_missing_pinned_file_fails_before_exec(self):
        data = manifest(); data['release'] = 'bad'
        with patch.object(module, 'secure_read_manifest', return_value=data), patch.object(module, 'verify_pin') as pin:
            with self.assertRaises(ValueError): module.command()
            pin.assert_not_called()
        with patch.object(module, 'secure_read_manifest', return_value=manifest()), patch.object(module, 'verify_pin', side_effect=FileNotFoundError):
            with self.assertRaises(FileNotFoundError): module.command()

    def test_root_is_also_refused_until_trust_chain_exists(self):
        with patch.object(module.os, 'geteuid', return_value=0), patch.object(module.os, 'execve') as execute:
            with self.assertRaises(ValueError): module.main()
            execute.assert_not_called()

    def test_nonroot_never_attempts_exec(self):
        with patch.object(module.os, 'geteuid', return_value=1000), patch.object(module.os, 'execve') as execute:
            with self.assertRaises(ValueError): module.main()
            execute.assert_not_called()


if __name__ == '__main__': unittest.main()

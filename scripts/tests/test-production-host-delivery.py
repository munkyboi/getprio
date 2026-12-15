import hashlib
import importlib.util
import io
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock
from types import SimpleNamespace

path = pathlib.Path(__file__).resolve().parents[1] / 'production-host-delivery.py'
spec = importlib.util.spec_from_file_location('host_delivery', path)
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.key = pathlib.Path(self.temp.name) / 'key'; self.key.write_bytes(b'synthetic-key'); self.key.chmod(0o600)

    def test_prepare_exact_archive(self):
        receiver, data = module.prepare(path.parent, os.getuid())
        self.assertTrue(receiver.startswith(b'#!/usr/bin/env python3'))
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:') as archive:
            names = archive.getnames()
            self.assertEqual(len(names), 20)
            self.assertIn('production-host-install.py', names)
            self.assertEqual(len(set(names)), len(names))

    def test_pinned_host_transport_and_payload(self):
        calls = []
        def runner(args, **kwargs):
            calls.append((args, kwargs))
            if args[0].endswith('ssh-keyscan'): return subprocess.CompletedProcess(args, 0, b'fixture-key\n')
            if args[0].endswith('ssh-keygen'): return subprocess.CompletedProcess(args, 0, ('256 ' + module.FINGERPRINT + ' fixture\n').encode())
            return subprocess.CompletedProcess(args, 0, b'Reviewed program stage created; installation not started\n')
        module.deliver(b'receiver', b'archive', self.key, runner)
        self.assertEqual(len(calls), 3)
        args, options = calls[-1]
        self.assertIn('StrictHostKeyChecking=yes', args)
        self.assertEqual(args[1:3], ['-F', '/dev/null'])
        for option in ('ClearAllForwardings=yes', 'ForwardAgent=no', 'IdentityAgent=none', 'ProxyCommand=none', 'GlobalKnownHostsFile=/dev/null'):
            self.assertIn(option, args)
        self.assertEqual(options['env'], module.CLEAN_ENV)
        self.assertEqual(options['input'], b'archive')
        self.assertEqual(options['timeout'], 120)
        self.assertIn('/usr/bin/python3 -I -c', args[-1])
        known = next(x.split('=', 1)[1] for x in args if x.startswith('UserKnownHostsFile='))
        self.assertFalse(os.path.exists(known))

    def test_explicit_install_uses_pinned_wrapper_and_empty_input(self):
        calls = []
        def runner(args, **kwargs):
            calls.append((args, kwargs))
            if args[0].endswith('ssh-keyscan'): return subprocess.CompletedProcess(args, 0, b'fixture-key\n')
            if args[0].endswith('ssh-keygen'): return subprocess.CompletedProcess(args, 0, ('256 ' + module.FINGERPRINT + ' fixture\n').encode())
            return subprocess.CompletedProcess(args, 0, b'Protected programs installed; pending retained by wrapper on uncertainty\n')
        module.install(self.key, runner)
        self.assertEqual(calls[-1][1]['input'], b'')
        self.assertIn('production-host-install.py', module.INSTALL_BOOTSTRAP)
        self.assertIn('getprio-runtime-lock.py', module.INSTALL_BOOTSTRAP)
        self.assertIn('d1f9bddb91f39be829e7b3de279d4b9153f61ecefff06d1e47165b5bab1851ae', module.INSTALL_BOOTSTRAP)

    def test_source_action_pins_code_and_bundle_before_transport(self):
        root = pathlib.Path(self.temp.name); bootstrap = root / 'production-source-bootstrap.py'; bundle = root / 'bundle'
        bootstrap.write_bytes(b'synthetic code'); bootstrap.chmod(0o600); bundle.write_bytes(b'synthetic bundle'); bundle.chmod(0o600)
        calls = []
        def runner(args, **kwargs):
            calls.append((args, kwargs))
            if args[0].endswith('ssh-keyscan'): return subprocess.CompletedProcess(args, 0, b'fixture-key\n')
            if args[0].endswith('ssh-keygen'): return subprocess.CompletedProcess(args, 0, ('256 ' + module.FINGERPRINT + ' fixture\n').encode())
            return subprocess.CompletedProcess(args, 0, b'Observed source baseline verified\n')
        with mock.patch.object(module, 'SOURCE_BOOTSTRAP_SHA256', hashlib.sha256(bootstrap.read_bytes()).hexdigest()), \
             mock.patch.object(module, 'SOURCE_BUNDLE_SHA256', hashlib.sha256(bundle.read_bytes()).hexdigest()):
            module.initialize_source(root, bundle.read_bytes(), self.key, runner)
            self.assertEqual(calls[-1][1]['input'], b'synthetic bundle')
            bundle.write_bytes(b'tampered')
            with self.assertRaisesRegex(ValueError, 'bundle mismatch'): module.initialize_source(root, bundle.read_bytes(), self.key, runner)
            self.assertEqual(len(calls), 3)

    def test_source_cli_reads_bounded_stdin(self):
        payload = b'x' * (module.MAX_FILE + 2)
        stdin = SimpleNamespace(buffer=io.BytesIO(payload))
        with mock.patch.object(module.sys, 'argv', ['delivery', '--source']), \
             mock.patch.object(module.sys, 'stdin', stdin), \
             mock.patch.object(module, 'initialize_source') as initialize, \
             mock.patch('builtins.print'):
            module.main()
        self.assertEqual(initialize.call_args.args[1], payload[:module.MAX_FILE + 1])

    def test_baselines_action_pins_both_programs_before_ssh(self):
        root = pathlib.Path(self.temp.name)
        bootstrap = root / 'production-baseline-bootstrap.py'; bootstrap.write_bytes(b'bootstrap'); bootstrap.chmod(0o600)
        initializer = root / 'production-baseline-initialize.cjs'; initializer.write_bytes(b'initializer'); initializer.chmod(0o600)
        calls = []
        def runner(args, **kwargs):
            calls.append((args, kwargs))
            if args[0].endswith('ssh-keyscan'): return subprocess.CompletedProcess(args, 0, b'fixture-key\n')
            if args[0].endswith('ssh-keygen'): return subprocess.CompletedProcess(args, 0, ('256 ' + module.FINGERPRINT + ' fixture\n').encode())
            return subprocess.CompletedProcess(args, 0, b'Baselines verified\n')
        with mock.patch.object(module, 'BASELINE_BOOTSTRAP_SHA256', hashlib.sha256(b'bootstrap').hexdigest()), \
             mock.patch.object(module, 'BASELINE_INITIALIZER_SHA256', hashlib.sha256(b'initializer').hexdigest()):
            module.initialize_baselines(root, self.key, runner)
            self.assertEqual(calls[-1][1]['input'], b'initializer')
            self.assertEqual(calls[-1][1]['timeout'], 360)
            initializer.write_bytes(b'tampered')
            with self.assertRaisesRegex(ValueError, 'program mismatch'): module.initialize_baselines(root, self.key, runner)
            self.assertEqual(len(calls), 3)

    def test_recovery_action_pins_and_frames_all_programs(self):
        root = pathlib.Path(self.temp.name)
        names = ('production-baseline-recovery.py', 'production-baseline-bootstrap.py', 'production-baseline-initialize.cjs')
        for name in names: (root / name).write_bytes(name.encode()); (root / name).chmod(0o600)
        calls = []
        def runner(args, **kwargs):
            calls.append((args, kwargs))
            if args[0].endswith('ssh-keyscan'): return subprocess.CompletedProcess(args, 0, b'fixture-key\n')
            if args[0].endswith('ssh-keygen'): return subprocess.CompletedProcess(args, 0, ('256 ' + module.FINGERPRINT + ' fixture\n').encode())
            return subprocess.CompletedProcess(args, 0, b'Baseline recovery verified\n')
        pins = [hashlib.sha256(name.encode()).hexdigest() for name in names]
        with mock.patch.object(module, 'BASELINE_RECOVERY_SHA256', pins[0]), mock.patch.object(module, 'BASELINE_BOOTSTRAP_SHA256', pins[1]), mock.patch.object(module, 'BASELINE_INITIALIZER_SHA256', pins[2]):
            module.recover_baselines(root, self.key, runner)
            payload = calls[-1][1]['input']; size = int.from_bytes(payload[:4], 'big')
            self.assertEqual(payload[4:4+size], names[1].encode()); self.assertEqual(payload[4+size:], names[2].encode())
            (root / names[0]).write_bytes(b'tampered')
            with self.assertRaisesRegex(ValueError, 'program mismatch'): module.recover_baselines(root, self.key, runner)
            self.assertEqual(len(calls), 3)

    def test_baseline_program_pins_match_repository(self):
        scripts = path.parent
        for name, digest in (('production-baseline-bootstrap.py', module.BASELINE_BOOTSTRAP_SHA256), ('production-baseline-recovery.py', module.BASELINE_RECOVERY_SHA256), ('production-baseline-initialize.cjs', module.BASELINE_INITIALIZER_SHA256)):
            self.assertEqual(hashlib.sha256((scripts / name).read_bytes()).hexdigest(), digest)

    def test_bad_host_key_stops_before_ssh(self):
        calls = []
        def runner(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, b'bad-key\n' if args[0].endswith('ssh-keyscan') else b'256 SHA256:wrong fixture\n')
        with self.assertRaisesRegex(ValueError, 'host key mismatch'): module.deliver(b'receiver', b'archive', self.key, runner)
        self.assertEqual(len(calls), 2)

    def test_unsafe_key_and_missing_action_refuse(self):
        self.key.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'unsafe'): module.deliver(b'receiver', b'archive', self.key)
        result = subprocess.run([sys.executable, str(path)], capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__': unittest.main()

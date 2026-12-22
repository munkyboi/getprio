import importlib.util
import os
import pathlib
import socket
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / 'sandbox-bridge-supervisor.py'
spec = importlib.util.spec_from_file_location('bridge_supervisor', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class BridgeSupervisor(unittest.TestCase):
    def test_early_exit_and_timeout_do_not_yield(self):
        for early in (True, False):
            with self.subTest(early=early), tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp).resolve(); directory = root / 'bridge'; endpoint = directory / '.s.PGSQL.55432'
                actual_lstat = os.lstat; children = []
                def root_lstat(name):
                    value = actual_lstat(name)
                    return SimpleNamespace(st_mode=value.st_mode, st_uid=0, st_dev=value.st_dev, st_ino=value.st_ino)
                class Child:
                    def __init__(self, *args, **kwargs): self.stopped = early; children.append(self)
                    def poll(self): return 0 if self.stopped else None
                    def send_signal(self, _): self.stopped = True
                    def wait(self, timeout): return 0
                helper = SimpleNamespace(verify_lock=lambda _: (1, 2, 3, 4))
                clock = iter([0, 0, 11])
                with patch.object(module, 'DIRECTORY', directory), patch.object(module, 'SOCKET', endpoint), \
                     patch.object(module.os, 'geteuid', return_value=0), patch.object(module.os, 'lstat', side_effect=root_lstat), \
                     patch.object(module.subprocess, 'Popen', Child), patch.object(module.time, 'monotonic', side_effect=lambda: next(clock)), \
                     patch.object(module.time, 'sleep'):
                    context = module.provision_bridge(helper=helper, fd=7, lock_identity=(1, 2, 3, 4), db_pid=88)
                    with self.assertRaises(ValueError): context.__enter__()
                    self.assertTrue(children[0].stopped)
                    self.assertFalse(directory.exists())

    def test_callback_failure_stops_child_but_retains_replaced_socket(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve(); directory = root / 'bridge'; endpoint = directory / '.s.PGSQL.55432'
            actual_lstat = os.lstat; children = []
            def root_lstat(name):
                value = actual_lstat(name)
                return SimpleNamespace(st_mode=value.st_mode, st_uid=0, st_dev=value.st_dev, st_ino=value.st_ino)
            class Child:
                def __init__(self, *args, **kwargs):
                    self.server = socket.socket(socket.AF_UNIX); self.server.bind(str(endpoint)); os.chmod(endpoint, 0o700); self.stopped = False; children.append(self)
                def poll(self): return 0 if self.stopped else None
                def send_signal(self, _): self.stopped = True; self.server.close()
                def wait(self, timeout): return 0
            helper = SimpleNamespace(verify_lock=lambda _: (1, 2, 3, 4))
            with patch.object(module, 'DIRECTORY', directory), patch.object(module, 'SOCKET', endpoint), \
                 patch.object(module.os, 'geteuid', return_value=0), patch.object(module.os, 'lstat', side_effect=root_lstat), \
                 patch.object(module.subprocess, 'Popen', Child):
                def replace_socket_and_fail():
                    with module.provision_bridge(helper=helper, fd=7, lock_identity=(1, 2, 3, 4), db_pid=88):
                        endpoint.unlink(); endpoint.write_text('replacement'); raise RuntimeError('callback failed')
                with self.assertRaisesRegex(ValueError, 'socket changed'): replace_socket_and_fail()
                self.assertTrue(children[0].stopped)
                self.assertEqual(endpoint.read_text(), 'replacement')

    def test_lock_change_stops_child_without_yielding(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve(); directory = root / 'bridge'; endpoint = directory / '.s.PGSQL.55432'
            actual_lstat = os.lstat; checks = iter([(1, 2, 3, 4), (9, 2, 3, 4)]); children = []
            def root_lstat(name):
                value = actual_lstat(name)
                return SimpleNamespace(st_mode=value.st_mode, st_uid=0, st_dev=value.st_dev, st_ino=value.st_ino)
            class Child:
                def __init__(self, *args, **kwargs): self.stopped = False; children.append(self)
                def poll(self): return 0 if self.stopped else None
                def send_signal(self, _): self.stopped = True
                def wait(self, timeout): return 0
            helper = SimpleNamespace(verify_lock=lambda _: next(checks))
            with patch.object(module, 'DIRECTORY', directory), patch.object(module, 'SOCKET', endpoint), \
                 patch.object(module.os, 'geteuid', return_value=0), patch.object(module.os, 'lstat', side_effect=root_lstat), \
                 patch.object(module.subprocess, 'Popen', Child):
                context = module.provision_bridge(helper=helper, fd=7, lock_identity=(1, 2, 3, 4), db_pid=88)
                with self.assertRaisesRegex(ValueError, 'lock changed'): context.__enter__()
                self.assertTrue(children[0].stopped)
                self.assertFalse(directory.exists())

    def test_owned_socket_and_directory_are_removed_after_callback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve(); directory = root / 'bridge'; endpoint = directory / '.s.PGSQL.55432'
            actual_lstat = os.lstat
            def root_lstat(name):
                value = actual_lstat(name)
                return SimpleNamespace(st_mode=value.st_mode, st_uid=0, st_dev=value.st_dev, st_ino=value.st_ino)
            class Child:
                def __init__(self, *args, **kwargs):
                    self.server = socket.socket(socket.AF_UNIX); self.server.bind(str(endpoint)); os.chmod(endpoint, 0o700); self.stopped = False
                def poll(self): return 0 if self.stopped else None
                def send_signal(self, _): self.stopped = True; self.server.close()
                def wait(self, timeout): return 0
            helper = SimpleNamespace(verify_lock=lambda fd: (1, 2, 3, 4) if fd == 7 else None)
            with patch.object(module, 'DIRECTORY', directory), patch.object(module, 'SOCKET', endpoint), \
                 patch.object(module.os, 'geteuid', return_value=0), patch.object(module.os, 'lstat', side_effect=root_lstat), \
                 patch.object(module.subprocess, 'Popen', Child):
                with module.provision_bridge(helper=helper, fd=7, lock_identity=(1, 2, 3, 4), db_pid=88) as child:
                    self.assertTrue(endpoint.exists())
                    self.assertIsInstance(child, Child)
                    self.assertIsNone(child.poll())
                self.assertFalse(directory.exists())
                self.assertTrue(child.stopped)

    def test_refuses_existing_directory_before_start(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = pathlib.Path(tmp).resolve() / 'bridge'; directory.mkdir()
            actual_lstat = os.lstat
            def root_lstat(name):
                value = actual_lstat(name)
                return SimpleNamespace(st_mode=value.st_mode, st_uid=0, st_dev=value.st_dev, st_ino=value.st_ino)
            helper = SimpleNamespace(verify_lock=lambda _: (1, 2, 3, 4))
            with patch.object(module, 'DIRECTORY', directory), patch.object(module.os, 'geteuid', return_value=0), \
                 patch.object(module.os, 'lstat', side_effect=root_lstat), patch.object(module.subprocess, 'Popen') as popen:
                with self.assertRaises(FileExistsError):
                    with module.provision_bridge(helper=helper, fd=7, lock_identity=(1, 2, 3, 4), db_pid=88): pass
                popen.assert_not_called()


if __name__ == '__main__': unittest.main()

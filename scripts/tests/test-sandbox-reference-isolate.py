import importlib.util
import pathlib
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('isolate', pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-isolate.py')
isolate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(isolate)

class Tests(unittest.TestCase):
    def test_wait_reaps_unrelated_child_and_propagates_exit(self):
        with mock.patch.object(isolate.os, 'waitpid', side_effect=[(41, 0), (42, 3 << 8)]):
            self.assertEqual(isolate.wait_for(42), 3)

    def test_signal_exit_is_not_reported_as_success(self):
        with mock.patch.object(isolate.os, 'waitpid', return_value=(42, 9)):
            self.assertEqual(isolate.wait_for(42), 137)

    def test_reopen_rejects_root_outside_authenticated_parent(self):
        with mock.patch.object(isolate, 'descriptor_identity', side_effect=[(1, 2), (1, 3)]), \
             mock.patch.object(isolate, 'descriptor_path', side_effect=['/safe/parent', '/other/root']), \
             mock.patch.object(isolate, 'open_checked') as opening:
            with self.assertRaises(ValueError):
                isolate.reattach_root(5, 6, '/safe/parent', 'root')
            opening.assert_not_called()

    def test_reopen_rejects_changed_parent(self):
        with mock.patch.object(isolate, 'descriptor_identity', side_effect=[(1, 2), (1, 3), (1, 99)]), \
             mock.patch.object(isolate, 'descriptor_path', side_effect=['/safe/parent', '/safe/parent/root']), \
             mock.patch.object(isolate, 'open_checked', return_value=20), \
             mock.patch.object(isolate.os, 'close') as close:
            with self.assertRaises(ValueError):
                isolate.reattach_root(5, 6, '/safe/parent', 'root')
            close.assert_called_once_with(20)

    def test_confirm_rejects_different_mount(self):
        with mock.patch.object(isolate, 'descriptor_identity', side_effect=[(1, 2), (1, 3)]), \
             mock.patch.object(isolate, 'descriptor_path', side_effect=['/safe/parent', '/safe/parent/root']), \
             mock.patch.object(isolate, 'mount_id', side_effect=['7', '8']), \
             mock.patch.object(isolate, 'open_checked') as opening:
            with self.assertRaises(ValueError):
                isolate.confirm_root(5, 6, '/safe/parent', 'root', (1, 2), (1, 3))
            opening.assert_not_called()

    def test_rejects_non_root_or_missing_args(self):
        with mock.patch.object(isolate.os, 'geteuid', return_value=1), \
             mock.patch.object(isolate.sys, 'argv', ['isolate']):
            with self.assertRaises(ValueError):
                isolate.main()

if __name__ == '__main__': unittest.main()

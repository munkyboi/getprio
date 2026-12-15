import importlib.util
import pathlib
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('cgroup', pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-cgroup.py')
cgroup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cgroup)

class Tests(unittest.TestCase):
    def test_kill_failure_retains_name_and_closes_descriptor(self):
        entry = mock.Mock(st_dev=1, st_ino=2)
        with mock.patch.object(cgroup, '_identity', return_value=(1, 2)), \
             mock.patch.object(cgroup.os, 'mkdir'), \
             mock.patch.object(cgroup.os, 'open', return_value=22), \
             mock.patch.object(cgroup.os, 'close') as close, \
             mock.patch.object(cgroup.os, 'stat', return_value=entry), \
             mock.patch.object(cgroup.os, 'rmdir') as remove, \
             mock.patch.object(cgroup, '_read_at', return_value=b'populated 0\nfrozen 0\n'), \
             mock.patch.object(cgroup, '_write_at', side_effect=OSError('synthetic')):
            with self.assertRaisesRegex(ValueError, 'cleanup uncertain; retain reference-'):
                with cgroup.reference_cgroup(10, lambda fd: True):
                    pass
            close.assert_called_once_with(22)
            remove.assert_not_called()

    def test_population_timeout_retains_cgroup(self):
        entry = mock.Mock(st_dev=1, st_ino=2)
        with mock.patch.object(cgroup, '_identity', return_value=(1, 2)), \
             mock.patch.object(cgroup.os, 'mkdir'), \
             mock.patch.object(cgroup.os, 'open', return_value=22), \
             mock.patch.object(cgroup.os, 'close') as close, \
             mock.patch.object(cgroup.os, 'stat', return_value=entry), \
             mock.patch.object(cgroup.os, 'rmdir') as remove, \
             mock.patch.object(cgroup, '_write_at'), \
             mock.patch.object(cgroup, '_read_at', side_effect=[b'populated 0\nfrozen 0\n', b'populated 1\nfrozen 0\n']), \
             mock.patch.object(cgroup.time, 'monotonic', side_effect=[0, 10]):
            with self.assertRaisesRegex(ValueError, 'cleanup uncertain; retain reference-'):
                with cgroup.reference_cgroup(10, lambda fd: True):
                    pass
            close.assert_called_once_with(22)
            remove.assert_not_called()

if __name__ == '__main__': unittest.main()

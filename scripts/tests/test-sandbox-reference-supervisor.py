import contextlib
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('supervisor', pathlib.Path(__file__).resolve().parents[1] / 'sandbox-reference-supervisor.py')
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)

class Group:
    def __init__(self, fail=False):
        self.events = []
        self.fail = fail

    @contextlib.contextmanager
    def reference_cgroup(self, fd, verify):
        self.events.append('create')
        try:
            yield 17
        finally:
            self.events.append('kill-and-wait')
            if self.fail:
                raise ValueError('cleanup uncertain')

    @contextlib.contextmanager
    def attach_handle(self, fd):
        self.events.append('open-attach')
        try:
            yield 18
        finally:
            self.events.append('close-attach')

    def verify_attached(self, fd, pid):
        return fd == 17 and pid == 20

class IPC:
    def __init__(self, group): self.group = group
    def exchange(self, **kwargs):
        self.group.events.append('exchange')
        assert kwargs['verify_child'](20, 18)
        return {'ok': True}

class Tests(unittest.TestCase):
    def run_supervisor(self, group):
        return supervisor.run_reference(cgroup=group, ipc=IPC(group), parent_fd=1,
                                        verify_parent=lambda fd: True, verify_boundary=lambda: True,
                                        argv=('fixed',), operation_id='a'*64, request={})

    def test_cleanup_precedes_return(self):
        group = Group()
        self.assertEqual(self.run_supervisor(group), {'ok': True})
        self.assertEqual(group.events, ['create', 'open-attach', 'exchange', 'close-attach', 'kill-and-wait'])

    def test_boundary_loss_after_cleanup_refuses_result(self):
        group = Group()
        checks = iter([True, False])
        client = IPC(group)
        with self.assertRaisesRegex(ValueError, 'boundary changed'):
            supervisor.run_reference(cgroup=group, ipc=client, parent_fd=1,
                                     verify_parent=lambda fd: True, verify_boundary=lambda: next(checks),
                                     argv=('fixed',), operation_id='a'*64, request={})
        self.assertEqual(group.events[-1], 'kill-and-wait')

    def test_ipc_failure_still_cleans_group(self):
        group = Group()
        class FailedIPC:
            def exchange(self, **kwargs):
                raise ValueError('ipc failed')
        client = FailedIPC()
        with self.assertRaisesRegex(ValueError, 'ipc failed'):
            supervisor.run_reference(cgroup=group, ipc=client, parent_fd=1,
                                     verify_parent=lambda fd: True, verify_boundary=lambda: True,
                                     argv=('fixed',), operation_id='a'*64, request={})
        self.assertEqual(group.events[-2:], ['close-attach', 'kill-and-wait'])

    def test_cleanup_failure_refuses_result(self):
        group = Group(fail=True)
        with self.assertRaisesRegex(ValueError, 'cleanup uncertain'):
            self.run_supervisor(group)

if __name__ == '__main__': unittest.main()

"""Held composition of a parent boundary, child IPC and cgroup cleanup.

The caller must authenticate all imported helpers, the cgroup-v2 parent, child
helper, executable and source; the executable must isolate and drop privileges
before reference work. A returned result is not authorization for clearance.
"""


def run_reference(*, cgroup, ipc, parent_fd, verify_parent, verify_boundary,
                  argv, operation_id, request, extra_fds=(), timeout=30):
    if verify_boundary() is not True:
        raise ValueError('Reference boundary unavailable')
    with cgroup.reference_cgroup(parent_fd, verify_parent) as child_fd:
        with cgroup.attach_handle(child_fd) as attach_fd:
            result = ipc.exchange(argv=argv, operation_id=operation_id, request=request,
                                  verify_boundary=verify_boundary, verify_child=lambda pid, _: cgroup.verify_attached(child_fd, pid),
                                  attach_fd=attach_fd, extra_fds=extra_fds, timeout=timeout)
    if verify_boundary() is not True:
        raise ValueError('Reference boundary changed')
    return result


if __name__ == '__main__':
    raise SystemExit('Reference supervisor is held until trusted isolation is installed.')

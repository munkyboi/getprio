"""Held cgroup-v2 lifecycle for an isolated reference child.

Caller must authenticate the parent cgroup, executable, marker and writer lock,
provide a genuinely isolated unprivileged wrapper, and never use this alone to
clear a marker. Only a freshly created child cgroup is controlled here.
"""
import contextlib
import os
import secrets
import select
import stat
import time


def _read_at(fd, name, limit=4096):
    handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
    try:
        data = os.read(handle, limit + 1)
        if len(data) > limit:
            raise ValueError('Reference cgroup state too large')
        return data
    finally:
        os.close(handle)


def _write_at(fd, name, data):
    handle = os.open(name, os.O_WRONLY | os.O_NOFOLLOW, dir_fd=fd)
    try:
        if os.write(handle, data) != len(data):
            raise ValueError('Reference cgroup write incomplete')
    finally:
        os.close(handle)


def _identity(fd):
    info = os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError('Unsafe reference cgroup directory')
    return info.st_dev, info.st_ino


def _start_time(pid):
    with open(f'/proc/{pid}/stat', 'rb') as source:
        data = source.read(65537)
    end = data.rfind(b')')
    if len(data) > 65536 or end < 0:
        raise ValueError('Invalid reference process stat')
    fields = data[end + 1:].split()
    if len(fields) < 20 or not fields[19].isdigit():
        raise ValueError('Invalid reference process start time')
    return fields[19]


def verify_attached(child_fd, pid):
    if type(pid) is not int or pid <= 1 or not hasattr(os, 'pidfd_open'):
        return False
    try:
        identity = _identity(child_fd)
        pidfd = os.pidfd_open(pid, 0)
        try:
            watcher = select.poll()
            watcher.register(pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
            if watcher.poll(0):
                return False
            started = _start_time(pid)
            with open(f'/proc/{pid}/status', 'rb') as source:
                status = source.read(65537)
            if len(status) > 65536:
                return False
            fields = {line.split(b':', 1)[0]: line.split(b':', 1)[1] for line in status.splitlines() if b':' in line}
            members = _read_at(child_fd, 'cgroup.procs', 65536).splitlines()
            return (fields.get(b'Pid', b'').strip() == str(pid).encode() and
                    fields.get(b'PPid', b'').strip() == str(os.getpid()).encode() and
                    members == [str(pid).encode()] and _start_time(pid) == started and
                    not watcher.poll(0) and _identity(child_fd) == identity)
        finally:
            os.close(pidfd)
    except (OSError, ValueError):
        return False


@contextlib.contextmanager
def attach_handle(child_fd):
    _identity(child_fd)
    handle = os.open('cgroup.procs', os.O_WRONLY | os.O_NOFOLLOW, dir_fd=child_fd)
    try:
        info = os.fstat(handle)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('Unsafe reference cgroup attachment')
        yield handle
    finally:
        os.close(handle)


def cleanup_cgroup(parent_fd, child_fd, name, parent_identity, identity, verify_parent, timeout):
    entry = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    if (_identity(parent_fd) != parent_identity or verify_parent(parent_fd) is not True or
            _identity(child_fd) != identity or (entry.st_dev, entry.st_ino) != identity):
        raise ValueError('Reference cgroup identity changed')
    # cgroup.kill affects this new-only subtree, including descendants.
    _write_at(child_fd, 'cgroup.kill', b'1')
    deadline = time.monotonic() + timeout
    while True:
        events = _read_at(child_fd, 'cgroup.events')
        if events == b'populated 0\nfrozen 0\n':
            break
        if time.monotonic() >= deadline:
            raise ValueError('Reference cgroup cleanup uncertain')
        time.sleep(0.05)
    entry = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    if (_identity(parent_fd) != parent_identity or verify_parent(parent_fd) is not True or
            _identity(child_fd) != identity or (entry.st_dev, entry.st_ino) != identity):
        raise ValueError('Reference cgroup identity changed')
    os.rmdir(name, dir_fd=parent_fd)

@contextlib.contextmanager
def reference_cgroup(parent_fd, verify_parent, timeout=5):
    """Yield a child cgroup fd; cleanup uncertainty always fails closed."""
    if type(parent_fd) is not int or not callable(verify_parent) or type(timeout) not in (int, float) or not 0 < timeout <= 30:
        raise ValueError('Invalid reference cgroup request')
    parent_identity = _identity(parent_fd)
    if verify_parent(parent_fd) is not True:
        raise ValueError('Untrusted reference cgroup parent')
    name = 'reference-' + secrets.token_hex(16)
    os.mkdir(name, 0o700, dir_fd=parent_fd)
    try:
        child_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
        try:
            identity = _identity(child_fd)
        except Exception:
            os.close(child_fd)
            raise
    except Exception as exc:
        raise ValueError(f'Reference cgroup setup uncertain; retain {name}') from exc
    try:
        if _identity(parent_fd) != parent_identity or verify_parent(parent_fd) is not True:
            raise ValueError('Reference cgroup parent changed')
        if _read_at(child_fd, 'cgroup.events') != b'populated 0\nfrozen 0\n':
            raise ValueError('Reference cgroup not empty')
        yield child_fd
    finally:
        try:
            cleanup_cgroup(parent_fd, child_fd, name, parent_identity, identity, verify_parent, timeout)
        except Exception as exc:
            raise ValueError(f'Reference cgroup cleanup uncertain; retain {name}') from exc
        finally:
            os.close(child_fd)



if __name__ == '__main__':
    raise SystemExit('Reference cgroup is held until a trusted launcher is installed.')

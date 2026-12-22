"""Manage one root-only sandbox DB bridge while a verified writer lock is held.

The trusted caller must authenticate the host, complete source closure, lock,
pending marker and sandbox service identity before calling. This module does
not clear the marker or perform database operations.
"""
import contextlib
import os
import pathlib
import signal
import stat
import subprocess
import time

DIRECTORY = pathlib.Path('/run/getprio-sandbox-provision')
SOCKET = DIRECTORY / '.s.PGSQL.55432'
NODE = '/usr/bin/node'
NSENTER = '/usr/bin/nsenter'
BRIDGE = '/var/www/getprio-sandbox/scripts/sandbox-db-provision-bridge.cjs'


def wait_for_socket(child, helper, fd, lock_identity):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if child.poll() is not None: raise ValueError('Sandbox bridge exited')
        if helper.verify_lock(fd) != lock_identity: raise ValueError('Sandbox lock changed')
        try: endpoint = os.lstat(SOCKET)
        except FileNotFoundError:
            time.sleep(0.05)
            continue
        if not stat.S_ISSOCK(endpoint.st_mode) or endpoint.st_uid != 0 or stat.S_IMODE(endpoint.st_mode) != 0o700:
            raise ValueError('Unsafe sandbox bridge socket')
        return (endpoint.st_dev, endpoint.st_ino)
    raise ValueError('Sandbox bridge startup timed out')


def cleanup_bridge(child, created, socket_identity):
    if child is not None and child.poll() is None:
        child.send_signal(signal.SIGTERM)
        try: child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill(); child.wait(timeout=5)
    elif child is not None:
        child.wait(timeout=5)
    current = os.lstat(DIRECTORY)
    if (current.st_dev, current.st_ino) != (created.st_dev, created.st_ino):
        raise ValueError('Sandbox bridge directory changed; retain state')
    try: endpoint = os.lstat(SOCKET)
    except FileNotFoundError: endpoint = None
    if endpoint is not None:
        if socket_identity is None or (endpoint.st_dev, endpoint.st_ino) != socket_identity:
            raise ValueError('Sandbox bridge socket changed; retain state')
        os.unlink(SOCKET)
    os.rmdir(DIRECTORY)


@contextlib.contextmanager
def provision_bridge(*, helper, fd, lock_identity, db_pid):
    if os.geteuid() != 0 or type(db_pid) is not int or db_pid <= 1 or helper.verify_lock(fd) != lock_identity:
        raise ValueError('Unsafe sandbox bridge request')
    parent = os.lstat(DIRECTORY.parent)
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_mode & 0o022:
        raise ValueError('Unsafe sandbox bridge parent')
    os.mkdir(DIRECTORY, 0o700)
    created = os.lstat(DIRECTORY)
    child = None
    socket_identity = None
    try:
        child = subprocess.Popen([NSENTER, '--target', str(db_pid), '--net', NODE, BRIDGE],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 env={'PATH':'/usr/bin:/bin', 'HOME':'/nonexistent', 'LC_ALL':'C'}, pass_fds=(fd,))
        socket_identity = wait_for_socket(child, helper, fd, lock_identity)
        yield child
        if child.poll() is not None or helper.verify_lock(fd) != lock_identity:
            raise ValueError('Sandbox bridge changed')
    finally:
        cleanup_bridge(child, created, socket_identity)

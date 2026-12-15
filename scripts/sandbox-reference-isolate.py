"""Held Linux reference namespace wrapper; caller must authenticate all inputs.

The inherited root must be an independently verified minimal, immutable tree
with only an isolated writable database area. This program does not authenticate
that tree, credentials, database identity or authorize marker clearance.
"""
import ctypes
import errno
import fcntl
import os
import resource
import re
import socket
import struct
import stat
import sys

libc = ctypes.CDLL(None, use_errno=True)
CLONE_NEWNS = 0x00020000
CLONE_NEWUTS = 0x04000000
CLONE_NEWIPC = 0x08000000
CLONE_NEWNET = 0x40000000
CLONE_NEWPID = 0x20000000
MS_RDONLY = 1
MS_NOSUID = 2
MS_NODEV = 4
MS_NOEXEC = 8
MS_REC = 16384
MS_PRIVATE = 1 << 18
PR_CAPBSET_DROP = 24
PR_SET_NO_NEW_PRIVS = 38
PR_CAP_AMBIENT = 47
PR_CAP_AMBIENT_CLEAR_ALL = 4
LINUX_CAPABILITY_VERSION_3 = 0x20080522
ROOT_PARENT = '/var/lib/getprio-reference/roots'
NODE = '/usr/bin/node'
REFERENCE_CHILD = '/opt/getprio/scripts/sandbox-reference-child.cjs'


class CapHeader(ctypes.Structure):
    _fields_ = [('version', ctypes.c_uint32), ('pid', ctypes.c_int)]


class CapData(ctypes.Structure):
    _fields_ = [('effective', ctypes.c_uint32), ('permitted', ctypes.c_uint32), ('inheritable', ctypes.c_uint32)]


def call(name, *args):
    if getattr(libc, name)(*args) != 0:
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))


def mount(source, target, kind, flags):
    call('mount', source, target, kind, ctypes.c_ulong(flags), None)


class OpenHow(ctypes.Structure):
    _fields_ = [('flags', ctypes.c_uint64), ('mode', ctypes.c_uint64), ('resolve', ctypes.c_uint64)]


def open_checked(directory_fd, path, resolve):
    how = OpenHow(os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, 0, resolve)
    result = libc.syscall(437, directory_fd, os.fsencode(path), ctypes.byref(how), ctypes.sizeof(how))
    if result < 0:
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))
    return result


def descriptor_identity(fd):
    info = os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError('Unsafe reference directory')
    return info.st_dev, info.st_ino


def descriptor_path(fd):
    path = os.readlink(f'/proc/self/fd/{fd}')
    parts = path.split('/')
    if (not path.startswith('/') or path == '/' or path.endswith(' (deleted)') or
            any(part in ('', '.', '..') for part in parts[1:])):
        raise ValueError('Unsafe reference directory path')
    return path


def mount_id(fd):
    with open(f'/proc/self/fdinfo/{fd}', encoding='ascii') as info:
        data = info.read(65537)
    if len(data) > 65536:
        raise ValueError('Reference mount information too large')
    values = [line.split(':', 1)[1].strip() for line in data.splitlines() if line.startswith('mnt_id:')]
    if len(values) != 1 or not values[0].isascii() or not values[0].isdigit():
        raise ValueError('Reference mount identity unavailable')
    with open('/proc/self/mountinfo', encoding='utf-8') as mounts:
        data = mounts.read(1048577)
    if len(data) > 1048576 or sum(line.split()[0] == values[0] for line in data.splitlines() if line.split()) != 1:
        raise ValueError('Reference mount not in current namespace')
    return values[0]


def confirm_root(parent_fd, root_fd, parent_path, name, parent_identity, root_identity):
    if (descriptor_identity(parent_fd) != parent_identity or descriptor_identity(root_fd) != root_identity or
            descriptor_path(parent_fd) != parent_path or descriptor_path(root_fd) != parent_path + '/' + name):
        raise ValueError('Reference directory identity changed')
    if mount_id(parent_fd) != mount_id(root_fd):
        raise ValueError('Reference root mount differs from parent')
    check = open_checked(parent_fd, name, 0x08 | 0x04 | 0x02)
    try:
        if descriptor_identity(check) != root_identity or mount_id(check) != mount_id(root_fd):
            raise ValueError('Reference directory name changed')
    finally:
        os.close(check)


def reattach_root(parent_fd, root_fd, expected_parent, name):
    parent_identity, root_identity = descriptor_identity(parent_fd), descriptor_identity(root_fd)
    parent_path, root_path = descriptor_path(parent_fd), descriptor_path(root_fd)
    if (not isinstance(expected_parent, str) or parent_path != expected_parent or
            not isinstance(name, str) or not name or name in ('.', '..') or '/' in name or
            root_path != parent_path + '/' + name):
        raise ValueError('Reference root is outside its parent')
    parent = open_checked(-100, parent_path, 0x04 | 0x02)
    try:
        if descriptor_identity(parent) != parent_identity:
            raise ValueError('Reference parent changed')
        root = open_checked(parent, name, 0x08 | 0x04 | 0x02)
        try:
            confirm_root(parent, root, parent_path, name, parent_identity, root_identity)
            return parent, root, parent_path, name, parent_identity, root_identity
        except Exception:
            os.close(root)
            raise
    except Exception:
        os.close(parent)
        raise


def enable_loopback():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as control:
        request = struct.pack('16sH14x', b'lo', 0)
        flags = struct.unpack('16sH14x', fcntl.ioctl(control, 0x8913, request))[1]
        fcntl.ioctl(control, 0x8914, struct.pack('16sH14x', b'lo', flags | 1))


def drop(uid, gid):
    for cap in range(64):
        if libc.prctl(PR_CAPBSET_DROP, cap, 0, 0, 0) != 0 and ctypes.get_errno() != errno.EINVAL:
            number = ctypes.get_errno()
            raise OSError(number, os.strerror(number))
    call('prctl', PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)
    header = CapHeader(LINUX_CAPABILITY_VERSION_3, 0)
    data = (CapData * 2)()
    call('capset', ctypes.byref(header), ctypes.byref(data))
    call('prctl', PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0)
    if os.geteuid() != uid or os.getegid() != gid or os.getgroups():
        raise ValueError('Reference privilege drop failed')


def close_extra(keep):
    limit = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
    if limit == resource.RLIM_INFINITY or limit > 1048576:
        raise ValueError('Reference descriptor limit too large')
    os.closerange(3, keep)
    os.closerange(keep + 1, limit)


def wait_for(pid):
    while True:
        waited, status = os.waitpid(-1, 0)
        if waited == pid:
            result = os.waitstatus_to_exitcode(status)
            return result if result >= 0 else 128 - result


def main():
    if len(sys.argv) != 8 or os.geteuid() != 0:
        raise ValueError('Invalid reference isolation request')
    root_fd, parent_fd, uid, gid = (int(item) for item in sys.argv[1:5])
    expected_parent, root_name, socket_fd = sys.argv[5], sys.argv[6], int(sys.argv[7])
    if (min(uid, gid) <= 0 or max(uid, gid) > 2147483647 or min(root_fd, parent_fd, socket_fd) < 3 or
            len({root_fd, parent_fd, socket_fd}) != 3 or expected_parent != ROOT_PARENT or
            not re.fullmatch(r'[a-f0-9]{64}', root_name, re.ASCII)):
        raise ValueError('Invalid reference isolation identity')
    info = os.fstat(root_fd)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError('Unsafe reference root')
    call('unshare', CLONE_NEWNS | CLONE_NEWNET | CLONE_NEWIPC | CLONE_NEWUTS | CLONE_NEWPID)
    mount(None, b'/', None, MS_REC | MS_PRIVATE)
    parent, replacement, parent_path, name, parent_identity, root_identity = reattach_root(parent_fd, root_fd, expected_parent, root_name)
    os.close(root_fd)
    os.close(parent_fd)
    root_fd = replacement
    enable_loopback()
    pid = os.fork()
    confirm_root(parent, root_fd, parent_path, name, parent_identity, root_identity)
    os.close(parent)
    os.fchdir(root_fd)
    os.chroot('.')
    os.chdir('/')
    os.close(root_fd)
    if pid:
        os.close(socket_fd)
        close_extra(socket_fd)
        drop(uid, gid)
        os._exit(max(0, min(255, wait_for(pid))))
    if not stat.S_ISDIR(os.lstat('/proc').st_mode):
        raise ValueError('Invalid reference proc mount')
    mount(b'proc', b'/proc', b'proc', MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC)
    close_extra(socket_fd)
    drop(uid, gid)
    target = os.fork()
    if target:
        os.close(socket_fd)
        os._exit(max(0, min(255, wait_for(target))))
    os.execve(NODE, [NODE, REFERENCE_CHILD, root_name, str(socket_fd)],
              {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'LC_ALL': 'C'})


if __name__ == '__main__':
    main()

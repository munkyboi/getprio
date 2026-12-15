"""Disposable guest only: private-namespace root reopen negative tests."""
import ctypes
import importlib.util
import os
import pathlib
import sys
import tempfile

if os.geteuid() != 0 or sys.platform != 'linux':
    raise SystemExit('Requires root in disposable Linux guest')
source = pathlib.Path(sys.argv[1]).resolve(strict=True)
spec = importlib.util.spec_from_file_location('isolate', source / 'scripts/sandbox-reference-isolate.py')
isolate = importlib.util.module_from_spec(spec); spec.loader.exec_module(isolate)
fixture = pathlib.Path(tempfile.mkdtemp(prefix='getprio-reopen-negative.', dir='/var/tmp'))
print('Retained synthetic fixture:', fixture, file=sys.stderr, flush=True)
parent = fixture / 'parent'; parent.mkdir()
root = parent / 'root'; root.mkdir()
parent_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
libc = ctypes.CDLL(None, use_errno=True)
old_ns = os.readlink('/proc/self/ns/mnt')
if libc.unshare(0x00020000) != 0:
    raise OSError(ctypes.get_errno(), 'unshare failed')
if os.readlink('/proc/self/ns/mnt') == old_ns:
    raise ValueError('Mount namespace unchanged')
if libc.mount(None, b'/', None, ctypes.c_ulong(16384 | (1 << 18)), None) != 0:
    raise OSError(ctypes.get_errno(), 'private propagation failed')

def refused(label, action):
    try:
        action()
    except (OSError, ValueError):
        print(label, 'refused', file=sys.stderr, flush=True)
    else:
        raise ValueError(label + ' unexpectedly accepted')

try:
    opened = isolate.reattach_root(parent_fd, root_fd, str(parent), 'root')
    os.close(opened[0]); os.close(opened[1])
    os.rename(root, parent / 'old-root'); root.mkdir()
    refused('root replacement', lambda: isolate.reattach_root(parent_fd, root_fd, str(parent), 'root'))
    renamed = fixture / 'renamed-parent'; os.rename(parent, renamed)
    refused('parent rename', lambda: isolate.reattach_root(parent_fd, root_fd, str(parent), 'root'))
    alias = fixture / 'alias'; alias.symlink_to(renamed, target_is_directory=True)
    alias_fd = os.open(alias, os.O_RDONLY | os.O_DIRECTORY)
    renamed_root_fd = os.open(renamed / 'old-root', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        refused('symlink parent', lambda: isolate.reattach_root(alias_fd, renamed_root_fd, str(alias), 'old-root'))
        refused('basename traversal', lambda: isolate.reattach_root(alias_fd, renamed_root_fd, str(alias), '../old-root'))
    finally:
        os.close(alias_fd); os.close(renamed_root_fd)
    mounted_parent = fixture / 'mounted-parent'; mounted_parent.mkdir()
    mounted_root = mounted_parent / 'root'; mounted_root.mkdir()
    if libc.mount(b'tmpfs', os.fsencode(mounted_root), b'tmpfs', ctypes.c_ulong(14), None) != 0:
        raise OSError(ctypes.get_errno(), 'synthetic tmpfs failed')
    mp = os.open(mounted_parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    mr = os.open(mounted_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        refused('separate root mount', lambda: isolate.reattach_root(mp, mr, str(mounted_parent), 'root'))
    finally:
        os.close(mp); os.close(mr)
    print('PASS: synthetic root reopen negative checks', file=sys.stderr, flush=True)
finally:
    os.close(parent_fd); os.close(root_fd)

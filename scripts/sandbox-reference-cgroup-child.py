"""Held attach-before-exec helper for the fixed reference isolation wrapper.

A trusted caller must authenticate these fixed executable/source paths and the
root descriptors before launching. No database work or clearance occurs here.
"""
import os
import re
import socket
import sys

PYTHON = '/usr/bin/python3'
ISOLATE = '/var/www/getprio-sandbox/scripts/sandbox-reference-isolate.py'
ROOT_PARENT = '/var/lib/getprio-reference/roots'


def number(value):
    if not isinstance(value, str) or not re.fullmatch(r'[1-9]\d{0,9}', value, re.ASCII):
        raise ValueError('Invalid reference child request')
    result = int(value)
    if result > 2147483647:
        raise ValueError('Invalid reference child request')
    return result


def main():
    if len(sys.argv) != 9:
        raise ValueError('Invalid reference child request')
    root_fd, parent_fd, uid, gid = map(number, sys.argv[1:5])
    expected_parent, root_name = sys.argv[5:7]
    attach_fd, socket_fd = map(number, sys.argv[7:9])
    if (expected_parent != ROOT_PARENT or not re.fullmatch(r'[a-f0-9]{64}', root_name, re.ASCII) or
            min(root_fd, parent_fd, attach_fd, socket_fd) < 3 or
            len({root_fd, parent_fd, attach_fd, socket_fd}) != 4):
        raise ValueError('Invalid reference child request')
    if os.write(attach_fd, b'0') != 1:
        raise ValueError('Reference cgroup attach failed')
    os.close(attach_fd)
    channel = socket.socket(fileno=socket_fd)
    channel.sendall(b'A')
    if channel.recv(1) != b'G':
        raise ValueError('Reference cgroup confirmation failed')
    channel.detach()
    args = [PYTHON, '-I', ISOLATE, str(root_fd), str(parent_fd), str(uid), str(gid),
            ROOT_PARENT, root_name, str(socket_fd)]
    os.execve(PYTHON, args, {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'LC_ALL': 'C'})


if __name__ == '__main__':
    main()

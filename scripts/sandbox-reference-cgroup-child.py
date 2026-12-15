"""Held attach-before-exec helper; executable and arguments must be authenticated.

The target must be a trusted wrapper that establishes namespaces, drops all
privileges, and refuses access to host credentials before any untrusted work.
"""
import os
import socket
import sys


def main():
    if len(sys.argv) < 4 or not sys.argv[-2].isascii() or not sys.argv[-2].isdigit():
        raise ValueError('Invalid cgroup child request')
    handle = int(sys.argv[-2])
    executable = sys.argv[1]
    if not os.path.isabs(executable):
        raise ValueError('Invalid cgroup child executable')
    if os.write(handle, b'0') != 1:
        raise ValueError('Reference cgroup attach failed')
    os.close(handle)
    channel = socket.socket(fileno=int(sys.argv[-1]))
    channel.sendall(b'A')
    if channel.recv(1) != b'G':
        raise ValueError('Reference cgroup confirmation failed')
    channel.detach()
    os.execve(executable, sys.argv[1:-2] + [sys.argv[-1]], {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'LC_ALL': 'C'})


if __name__ == '__main__':
    main()

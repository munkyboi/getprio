#!/usr/bin/env python3
"""Run a command under an advisory, inode-stable host runtime lock."""
import argparse
import fcntl
import os
import signal
import stat
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--lock-file', required=True)
    parser.add_argument('--timeout', type=int, default=300)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command or not os.path.isabs(args.lock_file) or args.timeout < 1:
        raise ValueError('absolute lock path, positive timeout and command required')
    directory = os.path.dirname(args.lock_file)
    try:
        os.mkdir(directory, 0o700)
    except FileExistsError:
        pass
    directory_stat = os.stat(directory, follow_symlinks=False)
    if not stat.S_ISDIR(directory_stat.st_mode) or directory_stat.st_uid != os.geteuid() or directory_stat.st_mode & 0o022:
        raise ValueError('lock directory must be private to its owner')
    fd = os.open(args.lock_file, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.geteuid() or metadata.st_mode & 0o077 or metadata.st_nlink != 1:
            raise ValueError('unsafe lock file')
        def timeout(_sig, _frame):
            raise TimeoutError('runtime lock unavailable')
        signal.signal(signal.SIGALRM, timeout)
        signal.alarm(args.timeout)
        fcntl.flock(fd, fcntl.LOCK_EX)
        signal.alarm(0)
        # Ensure path still refers to the locked inode; cooperating writers must
        # never unlink or replace this file. Unknown privileged writers can bypass it.
        named = os.stat(args.lock_file, follow_symlinks=False)
        if (metadata.st_dev, metadata.st_ino) != (named.st_dev, named.st_ino):
            raise ValueError('lock inode changed')
        child = subprocess.Popen(command, pass_fds=(fd,), start_new_session=True)
        def terminate(signum, _frame):
            try:
                os.killpg(child.pid, signum)
            except ProcessLookupError:
                pass
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, terminate)
        return child.wait()
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, TimeoutError) as error:
        print('Runtime lock failed:', str(error), file=sys.stderr)
        sys.exit(1)

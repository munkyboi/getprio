#!/usr/bin/env python3
"""Run a command under an advisory, inode-stable host runtime lock."""
import argparse
import fcntl
import os
import re
import signal
import stat
import subprocess
import sys
import time

BOOTSTRAP_COMPLETE = b'getprio-runtime-lock-v1\n'


def verify_bootstrap(directory):
    """Refuse incomplete installation; this does not replace writer freeze."""
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            os.stat('installation.pending', dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError('runtime lock installation incomplete')
        fd = os.open('installation.complete', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            marker = os.fstat(fd)
            if not stat.S_ISREG(marker.st_mode) or marker.st_uid != os.geteuid() or marker.st_mode & 0o077 or marker.st_nlink != 1 or os.read(fd, 128) != BOOTSTRAP_COMPLETE:
                raise ValueError('unsafe runtime lock completion marker')
        finally:
            os.close(fd)
    finally:
        os.close(parent)


def cleanup_abandoned_stages(directory):
    """Remove only validated private staging left by a previous lock holder."""
    root = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in os.listdir(root):
            if not re.fullmatch(r'stage\.[A-Za-z0-9]{6}', name):
                continue
            stage = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
            try:
                info = os.fstat(stage)
                if info.st_uid != os.geteuid() or info.st_mode & 0o077:
                    raise ValueError('unsafe abandoned staging directory')
                files = os.listdir(stage)
                if any(entry not in {'production.env', 'deploy.sh'} and not re.fullmatch(r'merged\.[A-Za-z0-9]{6}', entry) for entry in files):
                    raise ValueError('unexpected abandoned staging contents')
                for entry in files:
                    item = os.stat(entry, dir_fd=stage, follow_symlinks=False)
                    if not stat.S_ISREG(item.st_mode) or item.st_uid != os.geteuid() or item.st_mode & 0o077 or item.st_nlink != 1:
                        raise ValueError('unsafe abandoned staging file')
                for entry in files:
                    os.unlink(entry, dir_fd=stage)
            finally:
                os.close(stage)
            os.rmdir(name, dir_fd=root)
    finally:
        os.close(root)


def cleanup_apple_atomic_stage(directory, basename):
    """Remove only private, transaction-shaped files from a dedicated stage."""
    try:
        stage = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return
    try:
        info = os.fstat(stage)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError('unsafe Apple atomic staging directory')
        names = os.listdir(stage)
        for name in names:
            if not name.startswith(basename + '.oauth-') or not re.fullmatch(r'[0-9a-f]{24}', name[len(basename) + 7:]):
                raise ValueError('unexpected Apple atomic staging contents')
            item = os.stat(name, dir_fd=stage, follow_symlinks=False)
            if not stat.S_ISREG(item.st_mode) or item.st_uid != os.geteuid() or item.st_nlink != 1 or item.st_mode & 0o022:
                raise ValueError('unsafe Apple atomic staging file')
        for name in names:
            os.unlink(name, dir_fd=stage)
        os.fsync(stage)
    finally:
        os.close(stage)
    os.rmdir(directory)


def begin_operation(directory):
    """Persist a fail-closed marker before any protected child can run."""
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        marker = os.open('operation.pending', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            os.write(marker, b'Runtime operation requires quiescence verification after interruption.\n')
            os.fsync(marker)
        finally:
            os.close(marker)
        os.fsync(parent)
    finally:
        os.close(parent)


def finish_operation(directory):
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.unlink('operation.pending', dir_fd=parent)
        os.fsync(parent)
    finally:
        os.close(parent)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--lock-file', required=True)
    parser.add_argument('--timeout', type=int, default=300)
    parser.add_argument('--require-bootstrap', action='store_true', help='exercise bootstrap fence in a private fixture')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command or not os.path.isabs(args.lock_file) or args.timeout < 1:
        raise ValueError('absolute lock path, positive timeout and command required')
    # Privileged execution is restricted to the one shared production lock.
    # Non-root execution supports private, owner-validated synthetic test paths.
    if os.geteuid() == 0 and args.lock_file != '/root/getprio-runtime-lock/writer.lock':
        raise ValueError('unexpected privileged lock path')
    directory = os.path.dirname(args.lock_file)
    require_bootstrap = os.geteuid() == 0 or args.require_bootstrap
    if not require_bootstrap:
        try:
            os.mkdir(directory, 0o700)
        except FileExistsError:
            pass
    directory_stat = os.stat(directory, follow_symlinks=False)
    if not stat.S_ISDIR(directory_stat.st_mode) or directory_stat.st_uid != os.geteuid() or directory_stat.st_mode & 0o022:
        raise ValueError('lock directory must be private to its owner')
    if require_bootstrap:
        verify_bootstrap(directory)
    fd = os.open(args.lock_file, os.O_RDWR | os.O_NOFOLLOW | (0 if require_bootstrap else os.O_CREAT), 0o600)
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
        if require_bootstrap:
            verify_bootstrap(directory)
        if os.path.lexists(os.path.join(directory, 'operation.pending')):
            raise ValueError('previous runtime operation requires operator review')
        cleanup_abandoned_stages(directory)
        if os.geteuid() == 0:
            for stage, basename in (
                ('/var/www/getprio.getprio-apple-oauth-tmp', '.env'),
                ('/root/.pm2.getprio-apple-oauth-tmp', 'dump.pm2'),
                ('/root/getprio-apple-oauth-recovery.getprio-apple-oauth-tmp', 'pending.json'),
            ):
                cleanup_apple_atomic_stage(stage, basename)
        begin_operation(directory)
        child_env = os.environ.copy()
        child_env['GETPRIO_RUNTIME_LOCK_FD'] = str(fd)
        child = subprocess.Popen(command, pass_fds=(fd,), start_new_session=True, env=child_env)
        interrupted = False
        def terminate(signum, _frame):
            nonlocal interrupted
            interrupted = True
            try:
                os.killpg(child.pid, signum)
            except ProcessLookupError:
                pass
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, terminate)
        result = child.wait()
        # A worker (notably Node's execFile) may close the lock fd in its
        # children. Do not release while an inherited process group survives.
        while True:
            try:
                os.killpg(child.pid, 0)
            except ProcessLookupError:
                if result == 0 and not interrupted:
                    finish_operation(directory)
                return result
            time.sleep(0.1)
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, TimeoutError) as error:
        print('Runtime lock failed:', str(error), file=sys.stderr)
        sys.exit(1)

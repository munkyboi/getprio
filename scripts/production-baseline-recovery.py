#!/usr/bin/env python3
"""Recover only an identified interrupted baseline initialization.

The authenticated caller must independently inspect lingering descendants and
freeze writers. A crash between marker removals remains a manual-review state.
"""
import contextlib
import hashlib
import io
import os
import pathlib
import sys
import types

LOCK = pathlib.Path('/root/getprio-runtime-lock')
BOOTSTRAP_SHA = '579bf496e46e002c6671971eddd900b11c0e38e23e61f7b2f722d257388b7192'
RECOVERY_SHA = '422ba0f661b34a1c99acecf3bb6c176fff7643b3baab05533ce4537a0e9fe966'
GENERIC = b'Runtime operation requires quiescence verification after interruption.\n'
LIMIT = 4 * 1024 * 1024


def recover(bootstrap, initializer, source_recovery):
    def locked(fd):
        directory = os.open(LOCK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        previous = os.environ.get('GETPRIO_RUNTIME_LOCK_FD')
        try:
            generic = bootstrap.marker_state(directory, 'operation.pending', GENERIC)
            bootstrap.marker_state(directory, bootstrap.MARKER_NAME, bootstrap.MARKER_BYTES)
            os.environ['GETPRIO_RUNTIME_LOCK_FD'] = str(fd)
            with contextlib.redirect_stdout(io.StringIO()): bootstrap.run(initializer, recovering=True)
            if bootstrap.marker_state(directory, 'operation.pending', GENERIC) != generic: raise ValueError('pending marker changed')
            os.unlink('operation.pending', dir_fd=directory)
            os.fsync(directory)
        finally:
            os.close(directory)
            if previous is None: os.environ.pop('GETPRIO_RUNTIME_LOCK_FD', None)
            else: os.environ['GETPRIO_RUNTIME_LOCK_FD'] = previous
    source_recovery.with_pending_lock(LOCK, locked)


def main():
    if os.geteuid() != 0 or not sys.flags.isolated or len(sys.argv) != 1: raise ValueError('invalid invocation')
    header = sys.stdin.buffer.read(4)
    if len(header) != 4: raise ValueError('invalid input')
    length = int.from_bytes(header, 'big')
    if not 0 < length <= LIMIT: raise ValueError('invalid input')
    source = sys.stdin.buffer.read(length)
    initializer = sys.stdin.buffer.read(LIMIT + 1)
    if len(source) != length or hashlib.sha256(source).hexdigest() != BOOTSTRAP_SHA or len(initializer) > LIMIT: raise ValueError('program mismatch')
    bootstrap = types.ModuleType('getprio_baseline_bootstrap'); bootstrap.__file__ = '<authenticated-baseline-bootstrap>'
    exec(compile(source, bootstrap.__file__, 'exec'), bootstrap.__dict__)
    recovery_source = bootstrap.verified(LOCK / 'production-source-install-recovery.py', RECOVERY_SHA)
    recovery = types.ModuleType('getprio_source_recovery'); recovery.__file__ = str(LOCK / 'production-source-install-recovery.py')
    exec(compile(recovery_source, recovery.__file__, 'exec'), recovery.__dict__)
    recover(bootstrap, initializer, recovery)
    print('Baseline recovery verified')


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Baseline recovery unavailable; retain pending state and inspect before retry', file=sys.stderr)
        sys.exit(1)

#!/usr/bin/env python3
"""New-only sandbox PostgreSQL cluster initializer; never starts a server.

Run only through the existing writer-lock supervisor with independently frozen
writers and a protected operator manifest. Failures retain the pending marker
and any partial data directory for review; this is not a deployment workflow.
"""
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import signal
import stat
import subprocess
import sys

ROOT = pathlib.Path('/var/www/getprio-sandbox')
BASE = pathlib.Path('/var/lib/getprio-sandbox')
DATA = BASE / 'postgres'
MANIFEST = pathlib.Path('/root/getprio-sandbox-provision/cluster-init.json')
INITDB = pathlib.Path('/usr/lib/postgresql/16/bin/initdb')
CONTROLDATA = pathlib.Path('/usr/lib/postgresql/16/bin/pg_controldata')
SETPRIV = pathlib.Path('/usr/bin/setpriv')
DASH = pathlib.Path('/usr/bin/dash')
CAT = pathlib.Path('/usr/bin/cat')
ACCOUNT = 'getprio-sandbox-db'
INVALID_MANIFEST = 'invalid manifest'


def bootstrap_guard():
    # Verify the fixed root-owned path before importing the merged lock helper.
    for item in (pathlib.Path('/'), pathlib.Path('/var'), pathlib.Path('/var/www'), ROOT, ROOT / 'scripts'):
        st = os.lstat(item)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            raise ValueError('unsafe operator path')
    helper_path = ROOT / 'scripts/getprio-sandbox-provision-operator.py'
    st = os.lstat(helper_path)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022 or st.st_nlink != 1:
        raise ValueError('unsafe lock helper')
    spec = importlib.util.spec_from_file_location('sandbox_provision_guard', helper_path)
    if spec is None or spec.loader is None: raise ValueError('lock helper unavailable')
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper


def parse_manifest(raw):
    def unique_pairs(pairs):
        value = {}
        for key, item in pairs:
            if key in value: raise ValueError('duplicate manifest key')
            value[key] = item
        return value
    value = json.loads(raw, object_pairs_hook=unique_pairs)
    keys = {'sourceDigest', 'release', 'initdbSha256', 'controldataSha256', 'setprivSha256', 'dashSha256', 'catSha256', 'adminPassword'}
    if not isinstance(value, dict) or set(value) != keys or not all(isinstance(x, str) for x in value.values()):
        raise ValueError(INVALID_MANIFEST)
    for key in ('sourceDigest', 'initdbSha256', 'controldataSha256', 'setprivSha256', 'dashSha256', 'catSha256'):
        if not re.fullmatch(r'[a-f0-9]{64}', value[key]): raise ValueError(INVALID_MANIFEST)
    if not re.fullmatch(r'[a-f0-9]{40}', value['release']) or not re.fullmatch(r'[A-Za-z0-9_-]{32,256}', value['adminPassword']):
        raise ValueError(INVALID_MANIFEST)
    return value


def cluster_id(raw):
    if len(raw) > 65536: raise ValueError('invalid cluster evidence')
    match = re.search(rb'^Database system identifier:\s*([1-9]\d{0,19})\s*$', raw, re.MULTILINE | re.ASCII)
    if not match: raise ValueError('invalid cluster evidence')
    return match.group(1).decode('ascii')


def run_initdb(args, password, env, lock_fd):
    process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               env=env, start_new_session=True, pass_fds=(lock_fd,))
    try:
        process.communicate(input=(password + '\n').encode('ascii'), timeout=180)
    except subprocess.TimeoutExpired:
        # The shell relay and initdb share this newly created process group.
        try: os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        process.communicate()
        raise ValueError('cluster initialization timed out')
    if process.returncode != 0: raise ValueError('cluster initialization failed')


def validate_binaries(helper, manifest):
    for binary, key in ((INITDB, 'initdbSha256'), (CONTROLDATA, 'controldataSha256'), (SETPRIV, 'setprivSha256'),
                        (DASH, 'dashSha256'), (CAT, 'catSha256')):
        if helper.file_sha256(binary, 256 * 1024 * 1024) != manifest[key]: raise ValueError('executable identity mismatch')


def validate_context():
    if os.geteuid() != 0 or sys.argv[1:] != ['--writers-independently-frozen']:
        raise ValueError('root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__)) != ROOT / 'scripts/getprio-sandbox-cluster-init.py':
        raise ValueError('operator path mismatch')
    helper = bootstrap_guard()
    for directory in (BASE, MANIFEST.parent, INITDB.parent, SETPRIV.parent, helper.LOCK.parent): helper.ancestors(directory)
    helper.protected(MANIFEST.parent, True, private=True)
    fd_text = os.environ.get('GETPRIO_RUNTIME_LOCK_FD', '')
    if not re.fullmatch(r'[1-9]\d*', fd_text, flags=re.ASCII): raise ValueError('inherited lock required')
    fd = int(fd_text); lock_identity = helper.verify_lock(fd)
    if (helper.read_protected(helper.LOCK.parent / 'installation.complete', 128, private=True) != b'getprio-runtime-lock-v1\n' or
            os.path.lexists(helper.LOCK.parent / 'installation.pending')): raise ValueError('lock installation incomplete')
    if hashlib.sha256(helper.read_protected(pathlib.Path('/etc/machine-id'), 4096)).hexdigest() != helper.MACHINE_SHA256:
        raise ValueError('host identity mismatch')
    manifest = parse_manifest(helper.read_protected(MANIFEST, 16384, private=True))
    validate_binaries(helper, manifest)
    if helper.closure_digest() != manifest['sourceDigest']: raise ValueError('source identity mismatch')
    account = pwd.getpwnam(ACCOUNT)
    if account.pw_uid <= 0 or account.pw_gid <= 0 or pwd.getpwuid(account.pw_uid).pw_name != ACCOUNT:
        raise ValueError('unsafe service account')
    receipt_path = MANIFEST.parent / 'cluster-init-receipt.json'
    if os.path.lexists(DATA) or os.path.lexists(receipt_path): raise ValueError('cluster already exists')
    return helper, fd, lock_identity, manifest, account, receipt_path


def main():
    helper, fd, lock_identity, manifest, account, receipt_path = validate_context()
    basefd = os.open(BASE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        base = os.fstat(basefd); named = helper.protected(BASE, True)
        if (base.st_dev, base.st_ino) != (named.st_dev, named.st_ino): raise ValueError('cluster parent changed')
        os.mkdir(DATA.name, 0o700, dir_fd=basefd)
        os.chown(DATA.name, account.pw_uid, account.pw_gid, dir_fd=basefd, follow_symlinks=False)
        created = os.stat(DATA.name, dir_fd=basefd, follow_symlinks=False)
        if not stat.S_ISDIR(created.st_mode) or created.st_uid != account.pw_uid or stat.S_IMODE(created.st_mode) != 0o700:
            raise ValueError('cluster directory invalid')
        def unchanged():
            current = os.stat(DATA.name, dir_fd=basefd, follow_symlinks=False)
            return (current.st_dev, current.st_ino, current.st_uid) == (created.st_dev, created.st_ino, created.st_uid)
        privilege = [str(SETPRIV), f'--reuid={account.pw_uid}', f'--regid={account.pw_gid}', '--clear-groups', '--']
        env = {'PATH':'/usr/bin:/bin', 'HOME':str(BASE), 'LC_ALL':'C'}
        if helper.verify_lock(fd) != lock_identity or not unchanged(): raise ValueError('cluster boundary changed')
        # Create the relay pipe after dropping privileges: initdb reopens
        # /dev/stdin and cannot reopen a pipe owned by root on Linux.
        run_initdb([*privilege, str(DASH), '-c', '/usr/bin/cat | exec "$@"', 'sandbox-initdb',
                    str(INITDB), '-D', str(DATA), '-U', ACCOUNT, '--auth-local=peer',
                    '--auth-host=scram-sha-256', '--pwfile=/dev/stdin', '--no-instructions'],
                   manifest['adminPassword'], env, fd)
        if helper.verify_lock(fd) != lock_identity or not unchanged(): raise ValueError('cluster boundary changed')
        result = subprocess.run([*privilege, str(CONTROLDATA), str(DATA)], stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=env, timeout=15, check=True, pass_fds=(fd,))
        identity = cluster_id(result.stdout)
        if helper.verify_lock(fd) != lock_identity or not unchanged() or helper.closure_digest() != manifest['sourceDigest']:
            raise ValueError('cluster outcome requires review')
        receipt = {'version':1, 'release':manifest['release'], 'sourceDigest':manifest['sourceDigest'],
                   'clusterFingerprint':hashlib.sha256(identity.encode('ascii')).hexdigest(),
                   'serviceUid':account.pw_uid, 'serviceGid':account.pw_gid, 'dataDev':created.st_dev,
                   'dataIno':created.st_ino, 'markerDev':lock_identity[2], 'markerIno':lock_identity[3]}
        helper.publish_receipt(receipt_path, receipt)
        if helper.verify_lock(fd) != lock_identity or not unchanged(): raise ValueError('cluster outcome requires review')
    finally:
        os.close(basefd)
    print('Sandbox cluster initialized; operation remains pending independent review.')
    return 75


if __name__ == '__main__':
    try: sys.exit(main())
    except Exception:
        print('Sandbox cluster initialization refused or incomplete; preserve pending state for review.', file=sys.stderr)
        sys.exit(75)

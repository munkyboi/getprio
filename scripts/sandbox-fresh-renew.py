#!/usr/bin/env python3
"""Fresh sandbox renewal primitives; no standalone entrypoint yet."""
import json
import re
import hashlib
import os
import secrets
import stat


def validate_generation(raw_base, raw_key, previous_issued_at, now_ms, key_fingerprint,
                        production_database_fingerprint, sandbox_identity):
    """Validate a newly measured generation before any baseline is replaced."""
    if type(now_ms) is not int or (previous_issued_at is not None and type(previous_issued_at) is not int):
        raise ValueError('invalid generation clock')
    documents = []
    for raw in (raw_base, raw_key):
        if not isinstance(raw, str) or len(raw.encode('utf-8')) > 4096:
            raise ValueError('invalid generation document')
        value = json.loads(raw)
        if not isinstance(value, dict) or json.dumps(value, separators=(',', ':'), ensure_ascii=False) != raw:
            raise ValueError('noncanonical generation')
        documents.append(value)
    base, key = documents
    expected = {'version', 'release', 'issuedAt', 'expiresAt', 'clusterId', 'databaseId', 'roleId', 'productionClusterId', 'productionDatabaseId'}
    role_fields = {'version', 'release', 'roleId', 'issuedAt', 'expiresAt'}
    ids = ('clusterId', 'databaseId', 'roleId', 'productionClusterId', 'productionDatabaseId')
    if (set(base) != expected or any(not isinstance(base.get(k), str) or not re.fullmatch(r'[1-9][0-9]*', base[k]) for k in ids) or
            base['clusterId'] == base['productionClusterId'] or
            not all(isinstance(x, str) and re.fullmatch(r'[a-f0-9]{64}', x) for x in (key_fingerprint, production_database_fingerprint)) or
            hashlib.sha256((base['productionClusterId'] + ':' + base['productionDatabaseId']).encode('ascii')).hexdigest() != production_database_fingerprint or
            not isinstance(sandbox_identity, dict) or set(sandbox_identity) != {'clusterId', 'databaseId', 'roleId'} or
            any(base[k] != sandbox_identity[k] for k in sandbox_identity)):
        raise ValueError('invalid isolated database identity')
    issued = base.get('issuedAt'); expires = base.get('expiresAt'); release = base.get('release')
    if (type(base.get('version')) is not int or base['version'] != 1 or not isinstance(release, str) or
            not re.fullmatch(r'[a-f0-9]{40}', release) or type(issued) is not int or type(expires) is not int or not (0 <= issued <= 9007199254740991 and 0 <= expires <= 9007199254740991) or issued > now_ms or expires <= now_ms or
            expires <= issued or expires - issued > 900000 or
            (previous_issued_at is not None and issued <= previous_issued_at)):
        raise ValueError('generation must advance')
    for role, fingerprint in ((key, key_fingerprint),):
        if (set(role) != role_fields or type(role.get('version')) is not int or role['version'] != 1 or role.get('release') != release or
                type(role.get('issuedAt')) is not int or role['issuedAt'] != issued or
                not isinstance(role.get('roleId'), str) or not re.fullmatch(r'[1-9][0-9]*', role['roleId']) or
                hashlib.sha256((base['productionClusterId'] + ':' + role['roleId']).encode('ascii')).hexdigest() != fingerprint or
                type(role.get('expiresAt')) is not int or role['expiresAt'] <= now_ms or role['expiresAt'] > expires):
            raise ValueError('authority generation mismatch')
    return issued


def open_owned_directory(path, owner):
    if not isinstance(path, str) or not os.path.isabs(path) or os.path.normpath(path) != path:
        raise ValueError('invalid directory path')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for component in filter(None, path.split('/')):
            next_fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
            info = os.fstat(fd)
            if info.st_uid not in (0, owner) or info.st_mode & 0o022:
                raise ValueError('unsafe baseline ancestor')
        result = fd
        fd = None
        return result
    finally:
        if fd is not None: os.close(fd)


def read_owned_file(directory_fd, name, owner, mode, group=None):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory_fd)
    try:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != owner or before.st_nlink != 1 or
                stat.S_IMODE(before.st_mode) != mode or before.st_size > 4096 or
                (group is not None and before.st_gid != group)):
            raise ValueError('unsafe renewal file')
        raw = os.read(fd, 4097); after = os.fstat(fd)
        named = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
        identity = lambda item: (item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns, item.st_ctime_ns)
        if len(raw) != before.st_size or identity(before) != identity(after) or identity(before) != identity(named):
            raise ValueError('renewal file changed')
        return raw
    finally: os.close(fd)


def verify_previous_generation(control_fd, directories, names, owner, group):
    """Refuse uncertain markers and partial/mismatched previously published files."""
    if len(directories) != 2 or len(names) != 2: raise ValueError('invalid baseline destinations')
    try: os.stat('renew.pending', dir_fd=control_fd, follow_symlinks=False)
    except FileNotFoundError: pass
    else: raise ValueError('sandbox renewal requires inspection')
    try: receipt = read_owned_file(control_fd, 'renew-complete.json', owner, 0o600)
    except FileNotFoundError: receipt = None
    files = []
    for directory, name in zip(directories, names):
        fd = open_owned_directory(directory, owner)
        try:
            try: files.append(read_owned_file(fd, name, owner, 0o640, group))
            except FileNotFoundError: files.append(None)
        finally: os.close(fd)
    if receipt is None:
        if any(value is not None for value in files): raise ValueError('unrecorded baseline state')
        return None
    value = json.loads(receipt)
    if (not isinstance(value, dict) or set(value) != {'version', 'issuedAt', 'baseSha256', 'keySha256'} or
            type(value['version']) is not int or value['version'] != 1 or type(value['issuedAt']) is not int or
            json.dumps(value, separators=(',', ':')).encode() != receipt or any(raw is None for raw in files) or
            hashlib.sha256(files[0]).hexdigest() != value['baseSha256'] or
            hashlib.sha256(files[1]).hexdigest() != value['keySha256']):
        raise ValueError('previous baseline receipt mismatch')
    for raw in files:
        item = json.loads(raw)
        if not isinstance(item, dict) or item.get('issuedAt') != value['issuedAt']: raise ValueError('previous generation mismatch')
    return value['issuedAt']


def begin_pending(control_fd):
    fd = os.open('renew.pending', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=control_fd)
    try:
        info = os.fstat(fd)
        token = secrets.token_hex(32).encode('ascii')
        if os.write(fd, token) != len(token): raise OSError('short pending write')
        os.fsync(fd); os.fsync(control_fd)
        return info.st_dev, info.st_ino
    finally: os.close(fd)


def complete_pending(control_fd, pending_identity, issued_at, documents, directories, names, owner, group, verify_boundary):
    """Durably record exact completed bytes before removing the pending marker."""
    if verify_boundary() is not True: raise ValueError('sandbox boundary changed')
    pending = os.stat('renew.pending', dir_fd=control_fd, follow_symlinks=False)
    if not stat.S_ISREG(pending.st_mode) or (pending.st_dev, pending.st_ino) != pending_identity:
        raise ValueError('renewal marker changed')
    def verify_files():
        if len(documents) != 2 or len(directories) != 2 or len(names) != 2: return False
        for directory, name, expected in zip(directories, names, documents):
            fd = open_owned_directory(directory, owner)
            try:
                if read_owned_file(fd, name, owner, 0o640, group) != expected.encode(): return False
            finally: os.close(fd)
        return True
    if not verify_files(): raise ValueError('published baseline mismatch')
    value = {'version': 1, 'issuedAt': issued_at, 'baseSha256': hashlib.sha256(documents[0].encode()).hexdigest(),
             'keySha256': hashlib.sha256(documents[1].encode()).hexdigest()}
    raw = json.dumps(value, separators=(',', ':')).encode('ascii')
    temp = '.renew-complete-' + secrets.token_hex(16)
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=control_fd)
    try:
        if os.write(fd, raw) != len(raw): raise OSError('short receipt write')
        os.fsync(fd)
    finally: os.close(fd)
    os.replace(temp, 'renew-complete.json', src_dir_fd=control_fd, dst_dir_fd=control_fd)
    os.fsync(control_fd)
    if verify_boundary() is not True or not verify_files(): raise ValueError('sandbox boundary changed')
    current = os.stat('renew.pending', dir_fd=control_fd, follow_symlinks=False)
    if (current.st_dev, current.st_ino) != pending_identity: raise ValueError('renewal marker changed')
    os.unlink('renew.pending', dir_fd=control_fd)
    os.fsync(control_fd)


def publish_generation(directories, names, documents, owner, group, issued_at, verify_boundary):
    """Publish roles before base; a partial update fails authority generation checks.

    Caller must hold the sandbox renewal lock, authenticate every ancestor and
    exclude other privileged directory writers, and validate each document and
    database identity immediately before calling. These checks cannot exclude a
    hostile root process. Existing files retain the
    latest generation across restart, even after a partially completed update.
    """
    if len(directories) != 2 or len(names) != 2 or len(documents) != 2 or type(issued_at) is not int or not callable(verify_boundary) or verify_boundary() is not True:
        raise ValueError('invalid publication')
    if any(not isinstance(name, str) or not name or name in ('.', '..') or '/' in name for name in names):
        raise ValueError('invalid destination')
    fds = []; staged = []; originals = []
    try:
        for directory in directories:
            fd = open_owned_directory(directory, owner)
            fds.append(fd)
            info = os.fstat(fd)
            if info.st_uid != owner or info.st_mode & 0o022:
                raise ValueError('unsafe baseline directory')
        if len({(os.fstat(fd).st_dev, os.fstat(fd).st_ino, name) for fd, name in zip(fds, names)}) != 2:
            raise ValueError('duplicate baseline destination')
        # Refuse reuse even if a previous run stopped after writing just one role.
        for fd, name in zip(fds, names):
            try:
                oldfd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
            except FileNotFoundError:
                originals.append(None)
                continue
            try:
                old = os.fstat(oldfd)
                if not stat.S_ISREG(old.st_mode) or old.st_uid != owner or old.st_gid != group or old.st_nlink != 1 or stat.S_IMODE(old.st_mode) != 0o640 or old.st_size > 4096:
                    raise ValueError('unsafe existing baseline')
                raw = os.read(oldfd, 4097)
                after = os.fstat(oldfd)
                named = os.stat(name, dir_fd=fd, follow_symlinks=False)
                identity = lambda item: (item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns, item.st_ctime_ns)
                if len(raw) != old.st_size or identity(old) != identity(after) or identity(old) != identity(named):
                    raise ValueError('existing baseline changed')
                originals.append(identity(old))
                value = json.loads(raw)
                if not isinstance(value, dict) or type(value.get('issuedAt')) is not int or value['issuedAt'] >= issued_at:
                    raise ValueError('generation did not advance')
            finally:
                os.close(oldfd)
        for fd, raw in zip(fds, documents):
            data = raw.encode('utf-8')
            if len(data) > 4096 or json.loads(raw).get('issuedAt') != issued_at:
                raise ValueError('invalid publication document')
            temp = '.sandbox-renew-' + secrets.token_hex(16)
            out = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
            try:
                staged.append((fd, temp, os.fstat(out)))
                os.fchown(out, owner, group)
                os.fchmod(out, 0o640)
                view = memoryview(data)
                while view:
                    n = os.write(out, view)
                    if n <= 0: raise OSError('short baseline write')
                    view = view[n:]
                os.fsync(out)
                staged[-1] = (fd, temp, os.fstat(out))
            finally:
                os.close(out)
        # The base is the commit point: authority files can never be accepted
        # against another generation by the shared authority loader.
        for index in (1, 0):
            if verify_boundary() is not True: raise ValueError('sandbox boundary changed')
            fd, temp, staged_info = staged[index]
            stage_fd = os.open(temp, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
            try:
                current = os.fstat(stage_fd)
                data = os.read(stage_fd, 4097)
                expected_data = documents[index].encode('utf-8')
                if (not staged_info or not stat.S_ISREG(current.st_mode) or current.st_uid != owner or current.st_gid != group or
                        stat.S_IMODE(current.st_mode) != 0o640 or current.st_nlink != 1 or
                        (current.st_dev, current.st_ino, current.st_size) != (staged_info.st_dev, staged_info.st_ino, len(expected_data)) or
                        data != expected_data or os.fstat(stage_fd).st_mtime_ns != current.st_mtime_ns):
                    raise ValueError('staged baseline changed')
            finally:
                os.close(stage_fd)
            reopened = open_owned_directory(directories[index], owner)
            try:
                named_dir = os.fstat(reopened)
                opened_dir = os.fstat(fd)
                if (named_dir.st_dev, named_dir.st_ino) != (opened_dir.st_dev, opened_dir.st_ino):
                    raise ValueError('baseline directory changed')
            finally:
                os.close(reopened)
            try:
                previous = os.stat(names[index], dir_fd=fd, follow_symlinks=False)
                previous = (previous.st_dev, previous.st_ino, previous.st_size, previous.st_mtime_ns, previous.st_ctime_ns)
            except FileNotFoundError:
                previous = None
            if previous != originals[index]: raise ValueError('baseline destination changed')
            named_stage = os.stat(temp, dir_fd=fd, follow_symlinks=False)
            if (not stat.S_ISREG(named_stage.st_mode) or
                    (named_stage.st_dev, named_stage.st_ino, named_stage.st_size, named_stage.st_mtime_ns, named_stage.st_ctime_ns) !=
                    (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns, current.st_ctime_ns)):
                raise ValueError('staged baseline path changed')
            os.replace(temp, names[index], src_dir_fd=fd, dst_dir_fd=fd)
            staged[index] = (fd, None, staged_info)
            os.fsync(fd)
            if verify_boundary() is not True: raise ValueError('sandbox boundary changed')
    finally:
        for fd, temp, staged_info in staged:
            if temp is not None:
                try:
                    current = os.stat(temp, dir_fd=fd, follow_symlinks=False)
                    if staged_info and (current.st_dev, current.st_ino) == (staged_info.st_dev, staged_info.st_ino):
                        os.unlink(temp, dir_fd=fd)
                except FileNotFoundError: pass
        for fd in fds: os.close(fd)


def renew_once(*, measure, verify_boundary, directories, names, owner, group, now_ms,
               production_database_fingerprint, key_fingerprint, sandbox_identity):
    """Compose measured identity validation and fail-closed publication.

    The operator must authenticate the callbacks, source, database bridge,
    fingerprints and lock before invoking this function. It must run under a
    systemd-owned cgroup and retain failure state on timeout.
    """
    if not callable(measure) or not callable(verify_boundary) or verify_boundary() is not True:
        raise ValueError('sandbox boundary unavailable')
    values = measure()
    if not isinstance(values, dict) or set(values) != {'base', 'key'} or verify_boundary() is not True:
        raise ValueError('sandbox measurement unavailable')
    documents = [values['base'], values['key']]
    issued = validate_generation(*documents, None, now_ms(), key_fingerprint,
                                 production_database_fingerprint, sandbox_identity)
    publish_generation(directories, names, documents, owner, group, issued, verify_boundary)
    if verify_boundary() is not True: raise ValueError('sandbox boundary changed')
    return issued, documents

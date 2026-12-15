#!/usr/bin/env python3
"""Publish a measured sandbox baseline under the shared runtime lock.

Operator-only. Requires independently frozen writers, provisioned private
credentials, verified sandbox boundaries and a trusted root-owned source tree.
This does not start a sandbox or establish operating-system egress isolation.
"""
import fcntl
import contextlib
import grp
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import secrets
import stat
import subprocess
import sys
import time

ROOT = pathlib.Path('/var/www/getprio-sandbox')
CONTROL = pathlib.Path('/root/getprio-runtime-lock')
CREDENTIALS = pathlib.Path('/root/getprio-sandbox-baseline/credentials.json')
DESTINATION = pathlib.Path('/etc/getprio/sandbox-isolation-baseline.json')
MACHINE_SHA256 = 'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94'
NODE_SHA256 = '6295488653f0d93b0a157841746fef7e72cc4328cfb60c4bbe0ca2668a836ffd'
PRODUCTION_DB = 'b82dfb0e984f76a6b62c70fa71854af7fc0750f23738381d5e9b832a8687deee'
PRODUCTION_ROLE = '3984c33b40e838589e02981dadfa7a6f76c52632642c2909ca38ac306ef21000'
NODE = '/usr/bin/node'
BRIDGE_HELPER = ROOT / 'scripts/getprio-sandbox-provision-operator.py'
BRIDGE_HELPER_SHA256 = 'c28320da4259733d03dc69765ee0e727eaa53937663446a0db6221ff2d7ad869'
RECOVERY_HELPER = ROOT / 'scripts/getprio-sandbox-recovery-operator.py'
RECOVERY_HELPER_SHA256 = '9098386e33a6e0ce6c77aa55eab9286e0723f54db9e990d69bb35df4066fd002'
JS = """const M=require('node:module'),p=require('node:path');
const allowed=['backend','scripts','node_modules'].map(x=>p.resolve(process.cwd(),x));
const original=M._resolveFilename;
M._resolveFilename=function(...args){const out=original.apply(this,args);
  if(typeof out!=='string') throw Error();
  if(out.startsWith('node:')||M.builtinModules.includes(out)) return out;
  if(!p.isAbsolute(out)||!allowed.some(dir=>out.startsWith(dir+p.sep))) throw Error();
  return out;
};
const m=require('./backend/src/services/sandboxBaselineMeasurement');let s='';
process.stdin.setEncoding('utf8');process.stdin.on('data',x=>s+=x);
process.stdin.on('end',async()=>{try{const v=JSON.parse(s);if(v.sandboxBridge===true)v.sandboxClientFactory=require('./scripts/sandbox-provision-client.cjs').createSandboxProvisionClient;
process.stdout.write(await m.measureSandboxBaseline(v),()=>process.exit(0))}catch{process.exit(1)}})"""

WRITER_LOCK = 'writer.lock'
PENDING_MARKER = 'operation.pending'
FIELDS = {'version', 'release', 'issuedAt', 'expiresAt', 'clusterId', 'databaseId', 'roleId', 'productionClusterId', 'productionDatabaseId'}


def load_pinned_helper(path, expected):
    before = protected(path, False)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev,opened.st_ino,opened.st_size) != (before.st_dev,before.st_ino,before.st_size) or opened.st_size > 1024*1024:
            raise ValueError('bridge helper changed')
        data = os.read(fd,opened.st_size+1)
        if len(data) != opened.st_size or hashlib.sha256(data).hexdigest() != expected: raise ValueError('bridge helper mismatch')
    finally: os.close(fd)
    spec = importlib.util.spec_from_loader('baseline_bridge_helper',loader=None)
    module = importlib.util.module_from_spec(spec)
    exec(compile(data,str(path),'exec'),module.__dict__)
    return module


def load_bridge_helper():
    return load_pinned_helper(BRIDGE_HELPER, BRIDGE_HELPER_SHA256)


def linked_receipts(helper, recovery, credentials, identity):
    provision = recovery.load_manifest(helper)
    if provision.get('clusterMode') != 'separate' or provision['release'] != credentials['release'] or helper.closure_digest() != provision['sourceDigest']:
        raise ValueError('sandbox provision source mismatch')
    provision_path = helper.MANIFEST.parent / 'provision-receipt.json'
    provision_raw = helper.read_protected(provision_path,4096,private=True)
    provision_receipt = recovery.parse_receipt(provision_raw,provision,identity,helper)
    def read_receipt(name, keys):
        raw = helper.read_protected(helper.MANIFEST.parent/name,16384,private=True)
        value = json.loads(raw)
        if (not isinstance(value,dict) or set(value) != keys or json.dumps(value,separators=(',',':')).encode() != raw or
                type(value['version']) is not int or value['version'] != 1 or
                type(value['markerDev']) is not int or type(value['markerIno']) is not int or
                (value['markerDev'],value['markerIno']) != identity[2:] or
                value['release'] != provision['release'] or value['sourceDigest'] != provision['sourceDigest']):
            raise ValueError('invalid linked receipt')
        return raw,value
    accounts_raw,accounts = read_receipt('accounts-receipt.json',{'version','release','sourceDigest','groups','users','markerDev','markerIno'})
    runtime_raw,runtime = read_receipt('runtime-login-receipt.json',{'version','release','sourceDigest','sandboxClusterFingerprint',
        'runtimeId','loginRoleId','markerDev','markerIno'})
    groups=accounts['groups']; users=accounts['users']
    if (not isinstance(groups,dict) or not isinstance(users,dict) or type(groups.get('getprio-sandbox-control')) is not int or
            groups['getprio-sandbox-control'] <= 0 or type(users.get('getprio-sandbox')) is not int or users['getprio-sandbox'] <= 0 or
            grp.getgrgid(groups['getprio-sandbox-control']).gr_name != 'getprio-sandbox-control'):
        raise ValueError('sandbox account mismatch')
    account = pwd.getpwnam('getprio-sandbox')
    if (account.pw_uid != users['getprio-sandbox'] or account.pw_gid != groups['getprio-sandbox-control'] or
            runtime['runtimeId'] != provision_receipt['runtimeId'] or runtime['sandboxClusterFingerprint'] != provision_receipt['sandboxClusterFingerprint'] or
            runtime['loginRoleId'] != credentials['sandboxRoleId'] or provision_receipt['sandboxId'] != credentials['sandboxDatabaseId'] or
            runtime['sandboxClusterFingerprint'] != credentials['sandboxClusterFingerprint']): raise ValueError('sandbox receipt mismatch')
    return provision,provision_raw,accounts_raw,runtime_raw,groups['getprio-sandbox-control']


def protected(path, directory, *, private=False):
    info = os.lstat(path)
    if (stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_mode & (0o077 if private else 0o022) or
            (not stat.S_ISDIR(info.st_mode) if directory else not stat.S_ISREG(info.st_mode)) or
            (not directory and info.st_nlink != 1)):
        raise ValueError('unsafe protected path')
    return info


def ancestors(path):
    for item in reversed((path, *path.parents)):
        protected(item, True)


def read_private(path, limit):
    before = protected(path, False, private=True)
    if before.st_size > limit: raise ValueError('protected file too large')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        actual = os.fstat(fd)
        if (actual.st_dev, actual.st_ino, actual.st_size) != (before.st_dev, before.st_ino, before.st_size): raise ValueError('protected file changed')
        data = os.read(fd, limit + 1)
        if len(data) != actual.st_size: raise ValueError('protected file changed')
        return data
    finally: os.close(fd)


def tree_digest(directory, *, owner=0):
    """Hash a private regular-file tree; reject symlinks and changing files."""
    root = pathlib.Path(directory)
    digest = hashlib.sha256()
    count = 0
    def fail_walk(error): raise error
    for parent, dirs, files in os.walk(root, followlinks=False, onerror=fail_walk):
        dirs.sort(); files.sort()
        for name in dirs + files:
            item = pathlib.Path(parent) / name
            info = os.lstat(item)
            if (stat.S_ISLNK(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022 or
                    (not stat.S_ISDIR(info.st_mode) if name in dirs else not stat.S_ISREG(info.st_mode)) or
                    (name in files and info.st_nlink != 1)):
                raise ValueError('unsafe source tree')
            relative = os.fsencode(str(item.relative_to(root)))
            digest.update((b'D' if name in dirs else b'F') + len(relative).to_bytes(4, 'big') + relative)
            if name in files:
                fd = os.open(item, os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    opened = os.fstat(fd)
                    if (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns) != (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns): raise ValueError('source changed')
                    digest.update(info.st_size.to_bytes(8, 'big'))
                    while True:
                        chunk = os.read(fd, 1024 * 1024)
                        if not chunk: break
                        digest.update(chunk)
                    after = os.fstat(fd)
                    if (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (info.st_size, info.st_mtime_ns, info.st_ctime_ns): raise ValueError('source changed')
                finally: os.close(fd)
            count += 1
            if count > 200000: raise ValueError('source tree too large')
    return digest.hexdigest()


def pinned_file_digest(item):
    before = protected(item, False)
    fd = os.open(item, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        identity = lambda st: (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
        if identity(before) != identity(opened): raise ValueError('source changed')
        digest = hashlib.sha256()
        while True:
            chunk = os.read(fd, 1024 * 1024)
            if not chunk: break
            digest.update(chunk)
        if identity(os.fstat(fd)) != identity(opened): raise ValueError('source changed')
        return digest.hexdigest()
    finally: os.close(fd)


def closure_digest():
    trees = [ROOT / 'backend', ROOT / 'scripts']
    if os.path.lexists(ROOT / 'node_modules'): trees.append(ROOT / 'node_modules')
    for tree in trees: ancestors(tree)
    parts = [tree_digest(tree) for tree in trees]
    parts.extend(pinned_file_digest(ROOT / name) for name in ('package.json', 'package-lock.json'))
    return hashlib.sha256(''.join(parts).encode('ascii')).hexdigest()


def validate_result(raw, release, now, separate=None):
    if len(raw) > 4096: raise ValueError('invalid baseline')
    data = json.loads(raw)
    if not isinstance(data, dict) or set(data) != FIELDS or json.dumps(data, separators=(',', ':')).encode() != raw:
        raise ValueError('invalid baseline')
    if type(data['version']) is not int or data['version'] != 1 or data['release'] != release: raise ValueError('invalid baseline')
    for name in ('clusterId', 'databaseId', 'roleId', 'productionClusterId', 'productionDatabaseId'):
        if not isinstance(data[name], str) or not re.fullmatch(r'[1-9][0-9]*', data[name]): raise ValueError('invalid baseline')
    observed = hashlib.sha256((data['productionClusterId'] + ':' + data['productionDatabaseId']).encode('ascii')).hexdigest()
    if observed != PRODUCTION_DB: raise ValueError('unexpected production database')
    if data['clusterId'] == data['productionClusterId'] and data['databaseId'] == data['productionDatabaseId']:
        raise ValueError('invalid baseline')
    if separate is not None and (data['clusterId'] == data['productionClusterId'] or
            hashlib.sha256(data['clusterId'].encode('ascii')).hexdigest() != separate['sandboxClusterFingerprint'] or
            data['databaseId'] != separate['sandboxDatabaseId'] or data['roleId'] != separate['sandboxRoleId']):
        raise ValueError('unexpected sandbox identity')
    if (type(data['issuedAt']) is not int or type(data['expiresAt']) is not int or data['issuedAt'] > now or
            data['expiresAt'] <= now or data['expiresAt'] - data['issuedAt'] > 900000): raise ValueError('invalid baseline')


def publish(directory, raw, *, owner, group=None):
    """Atomic publication, preserving existing baseline in a durable backup."""
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != owner or info.st_mode & 0o022: raise ValueError('unsafe baseline directory')
        name = 'sandbox-isolation-baseline.json'
        try: existing = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
        except FileNotFoundError: existing = None
        backup = None
        if existing is not None:
            try:
                item = os.fstat(existing)
                if not stat.S_ISREG(item.st_mode) or item.st_uid != owner or item.st_mode & 0o022 or item.st_nlink != 1 or item.st_size > 4096: raise ValueError('unsafe prior baseline')
                before = os.read(existing, 4097)
                if len(before) != item.st_size: raise ValueError('prior baseline changed')
            finally: os.close(existing)
            backup = '.baseline-auto-backup-' + secrets.token_hex(16)
            write_new(fd, backup, before)
            os.fsync(fd)
        temp = '.baseline-new-' + secrets.token_hex(16)
        write_new(fd, temp, raw, group=group)
        os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
        os.fsync(fd)
        if backup is not None: prune_backups(fd, '.baseline-auto-backup-', owner, 4096, backup)
    finally: os.close(fd)


def prune_backups(directory, prefix, owner, limit, keep):
    """Retain the newest verified backup; refuse ambiguous owned-looking entries."""
    backups=[]
    for name in os.listdir(directory):
        if not re.fullmatch(re.escape(prefix)+r'[a-f0-9]{32}',name): continue
        item=os.stat(name,dir_fd=directory,follow_symlinks=False)
        if (not stat.S_ISREG(item.st_mode) or item.st_uid!=owner or item.st_nlink!=1 or
                item.st_mode&0o022 or item.st_size>limit): raise ValueError('unsafe baseline backup')
        backups.append((name,item.st_dev,item.st_ino,item.st_size,item.st_mtime_ns,item.st_ctime_ns))
    saved={entry[0]:entry[1:] for entry in backups}
    if keep not in saved: raise ValueError('latest baseline backup missing')
    def unchanged(name):
        item=os.stat(name,dir_fd=directory,follow_symlinks=False)
        identity=(item.st_dev,item.st_ino,item.st_size,item.st_mtime_ns,item.st_ctime_ns)
        return (stat.S_ISREG(item.st_mode) and item.st_uid==owner and item.st_nlink==1 and
                not item.st_mode&0o022 and item.st_size<=limit and identity==saved[name])
    for name,*_ in backups:
        if name==keep: continue
        if not unchanged(keep) or not unchanged(name): raise ValueError('baseline backup changed')
        os.unlink(name,dir_fd=directory)
    if len(backups)>1: os.fsync(directory)


def write_new(directory, name, data, *, group=None):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        remaining = memoryview(data)
        while remaining:
            written = os.write(fd, remaining)
            if written <= 0: raise OSError('short write')
            remaining = remaining[written:]
        if group is not None:
            if type(group) is not int or group <= 0: raise ValueError('invalid baseline group')
            os.fchown(fd,-1,group); os.fchmod(fd,0o640)
            current=os.fstat(fd)
            if current.st_gid != group or stat.S_IMODE(current.st_mode) != 0o640: raise ValueError('invalid baseline access')
        os.fsync(fd)
        return os.fstat(fd)
    finally: os.close(fd)


def verify_named_inode(path, expected, *, owner):
    current = os.lstat(path)
    if (not stat.S_ISREG(current.st_mode) or current.st_uid != owner or current.st_nlink != 1 or
            stat.S_IMODE(current.st_mode) != 0o600 or (current.st_dev, current.st_ino) != (expected.st_dev, expected.st_ino)):
        raise ValueError('protected operation identity changed')


def read_credentials(handoff):
    credentials_raw = read_private(CREDENTIALS, 16384)
    credentials = json.loads(credentials_raw)
    if (not isinstance(credentials, dict) or set(credentials) not in ({'productionUrl', 'sandboxUrl', 'sourceDigest', 'release'},
            {'productionUrl', 'sandboxUrl', 'sourceDigest', 'release', 'clusterMode',
             'sandboxClusterFingerprint', 'sandboxDatabaseId', 'sandboxRoleId'}) or
            not all(isinstance(v, str) and v for v in credentials.values()) or (not re.fullmatch(r'[a-f0-9]{64}', credentials['sourceDigest']) or not re.fullmatch(r'[a-f0-9]{40}', credentials['release']))):
        raise ValueError('invalid credentials')
    if 'clusterMode' in credentials and (credentials['clusterMode'] != 'separate' or
            not re.fullmatch(r'[a-f0-9]{64}',credentials['sandboxClusterFingerprint']) or
            not all(re.fullmatch(r'[1-9]\d*',credentials[key],flags=re.ASCII) for key in ('sandboxDatabaseId','sandboxRoleId'))):
        raise ValueError('invalid cluster mode')
    if handoff and credentials.get('clusterMode') != 'separate': raise ValueError('separate cluster required')
    protected(NODE, False)
    with open(NODE, 'rb') as handle:
        if hashlib.sha256(handle.read()).hexdigest() != NODE_SHA256: raise ValueError('unexpected node')
    if closure_digest() != credentials['sourceDigest']: raise ValueError('unapproved source closure')
    return credentials_raw, credentials


def measure(lock, handoff, renewal, credentials, release, environment, helper, identity, receipt_identity, recovery, linked):
    evidence = {'productionUrl': credentials['productionUrl'], 'sandboxUrl': credentials['sandboxUrl'],
                'productionDatabaseFingerprint': PRODUCTION_DB, 'productionRoleFingerprint': PRODUCTION_ROLE, 'release': release}
    if credentials.get('clusterMode') == 'separate':
        evidence.update({'sandboxBridge':True,'sandboxClusterFingerprint':credentials['sandboxClusterFingerprint'],
                         'sandboxDatabaseId':credentials['sandboxDatabaseId'],'sandboxRoleId':credentials['sandboxRoleId']})
        identity = helper.verify_lock(lock)
        bridge = helper.bridge_context(lock, identity)
    else: bridge = contextlib.nullcontext()
    with bridge:
        if handoff:
            provision,provision_raw,_,_,_ = linked
            receipt = recovery.parse_receipt(provision_raw,provision,receipt_identity,helper)
            recovery_input={'adminUrl':provision['adminUrl'],'productionUrl':provision['productionUrl'],'receipt':receipt}
            verified=subprocess.run([NODE,str(recovery.CHILD)],cwd=ROOT,env=environment,input=json.dumps(recovery_input).encode(),
                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=100,check=True,pass_fds=(lock,))
            if (verified.stdout != b'verified-hold' or linked_receipts(helper,recovery,credentials,receipt_identity) != linked or
                    (renewal is not None and renewal[1]()!=identity)):
                raise ValueError('sandbox recovery changed')
        result = subprocess.run([NODE, '-e', JS], cwd=ROOT, env=environment, input=json.dumps(evidence).encode(),
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=True, pass_fds=(lock,))
    return result, identity


def finish(lock_info, handoff, renewal, credentials, credentials_raw, release, helper, identity, receipt_identity, recovery, linked, marker, result):
    lock, opened = lock_info
    separate = credentials if credentials.get('clusterMode') == 'separate' else None
    validate_result(result.stdout, release, int(time.time() * 1000), separate)
    if closure_digest() != credentials['sourceDigest']: raise ValueError('source changed')
    validate_result(result.stdout, release, int(time.time() * 1000), separate)
    verify_named_inode(CONTROL / WRITER_LOCK, opened, owner=0)
    verify_named_inode(CONTROL / PENDING_MARKER, marker, owner=0)
    if (read_private(CREDENTIALS,16384) != credentials_raw or
            (handoff and (helper.verify_lock(lock)!=identity or linked_receipts(helper,recovery,credentials,receipt_identity) != linked or
                          (renewal is not None and renewal[1]()!=identity)))):
        raise ValueError('sandbox receipts changed')
    if handoff: publish(DESTINATION.parent, result.stdout, owner=0, group=linked[4])
    else: publish(DESTINATION.parent, result.stdout, owner=0)
    verify_named_inode(CONTROL / WRITER_LOCK, opened, owner=0)
    verify_named_inode(CONTROL / PENDING_MARKER, marker, owner=0)
    if handoff and (helper.verify_lock(lock)!=identity or (renewal is not None and renewal[1]()!=identity)): raise ValueError('sandbox lock changed')
    if not handoff:
        os.unlink(CONTROL / PENDING_MARKER)
        fd = os.open(CONTROL, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try: os.fsync(fd)
        finally: os.close(fd)


def run_locked(lock, opened, handoff, renewal):
    # All read-only identity and release checks occur before the marker.
    credentials_raw, credentials = read_credentials(handoff)
    # Release and source digest are supplied together in the private,
    # independently verified operator manifest. Never execute repository
    # Git configuration or hooks in the privileged producer.
    release = credentials['release']
    environment = {'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent'}
    helper = load_bridge_helper() if credentials.get('clusterMode') == 'separate' else None
    identity = receipt_identity = recovery = linked = None
    if handoff:
        marker = protected(CONTROL/PENDING_MARKER,False,private=True)
        if stat.S_IMODE(marker.st_mode) != 0o600: raise ValueError('unsafe pending marker')
        identity = helper.verify_lock(lock)
        receipt_identity=renewal[0] if renewal is not None else identity
        if renewal is not None and renewal[1]()!=identity: raise ValueError('renewal changed')
        recovery = load_pinned_helper(RECOVERY_HELPER,RECOVERY_HELPER_SHA256)
        linked = linked_receipts(helper,recovery,credentials,receipt_identity)
    else:
        directory = os.open(CONTROL, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try: marker = write_new(directory, PENDING_MARKER, b'Sandbox baseline operation requires recovery review.\n'); os.fsync(directory)
        finally: os.close(directory)
    try:
        result, identity = measure(lock, handoff, renewal, credentials, release, environment, helper, identity, receipt_identity, recovery, linked)
        finish((lock, opened), handoff, renewal, credentials, credentials_raw, release, helper, identity, receipt_identity, recovery, linked, marker, result)
    finally:
        # On any uncertain failure the durable pending marker stays put.
        pass


def validate_invocation(inherited_lock, renewal):
    args=sys.argv[1:]
    handoff=args == ['--writers-independently-frozen','--existing-pending']
    if os.geteuid() != 0 or (not handoff and args != ['--writers-independently-frozen']):
        raise ValueError('root and independently verified freeze required')
    if inherited_lock is not None and (not handoff or type(inherited_lock) is not int or inherited_lock < 0):
        raise ValueError('invalid inherited lock')
    if renewal is not None and (inherited_lock is None or not isinstance(renewal,tuple) or len(renewal)!=2 or not callable(renewal[1])):
        raise ValueError('invalid renewal context')
    return handoff


def main(inherited_lock=None, renewal=None):
    handoff = validate_invocation(inherited_lock, renewal)
    for item in (CONTROL, CREDENTIALS.parent, DESTINATION.parent, ROOT, pathlib.Path('/usr/bin')): ancestors(item)
    protected('/etc/machine-id', False)
    with open('/etc/machine-id', 'rb') as machine:
        if hashlib.sha256(machine.read(4097)).hexdigest() != MACHINE_SHA256: raise ValueError('host identity mismatch')
    protected(CONTROL, True, private=True); protected(CREDENTIALS.parent, True, private=True)
    lock = os.open(CONTROL / WRITER_LOCK, os.O_RDWR | os.O_NOFOLLOW) if inherited_lock is None else os.dup(inherited_lock)
    try:
        opened = os.fstat(lock); named = protected(CONTROL / WRITER_LOCK, False, private=True)
        if (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino): raise ValueError('lock changed')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        named = protected(CONTROL / WRITER_LOCK, False, private=True)
        if (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino): raise ValueError('lock changed')
        if read_private(CONTROL / 'installation.complete', 128) != b'getprio-runtime-lock-v1\n' or os.path.lexists(CONTROL / 'installation.pending'): raise ValueError('lock unavailable')
        run_locked(lock, opened, handoff, renewal)
    finally: os.close(lock)


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Sandbox baseline operation refused; inspect the pending marker.', file=sys.stderr)
        sys.exit(1)

#!/usr/bin/env python3
"""Provision a new sandbox via the merged runtime-lock wrapper only.

A successful run deliberately retains operation.pending. Provisioning creates
NOLOGIN roles and does not start services or enable workflows. Host identity,
source manifest provenance, writer freeze, egress and recovery require
independent verification before this operator can be used.
"""
import hashlib
import contextlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
from types import SimpleNamespace
from urllib.parse import urlsplit

ROOT = pathlib.Path('/var/www/getprio-sandbox')
LOCK = pathlib.Path('/root/getprio-runtime-lock/writer.lock')
PENDING = LOCK.parent / 'operation.pending'
MANIFEST = pathlib.Path('/root/getprio-sandbox-provision/credentials.json')
NODE = pathlib.Path('/usr/bin/node')
NODE_SHA256 = '6295488653f0d93b0a157841746fef7e72cc4328cfb60c4bbe0ca2668a836ffd'
MACHINE_SHA256 = 'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94'
PROD_DB = 'b82dfb0e984f76a6b62c70fa71854af7fc0750f23738381d5e9b832a8687deee'
PROD_ROLE = '3984c33b40e838589e02981dadfa7a6f76c52632642c2909ca38ac306ef21000'
JS = r"""const M=require('node:module'),p=require('node:path');
const allowed=['backend','scripts','database','node_modules'].map(x=>p.resolve(process.cwd(),x));
const resolve=M._resolveFilename; M._resolveFilename=function(...a){const out=resolve.apply(this,a);
 if(typeof out!=='string')throw Error(); if(out.startsWith('node:')||M.builtinModules.includes(out))return out;
 if(!p.isAbsolute(out)||!allowed.some(d=>out.startsWith(d+p.sep)))throw Error();return out;};
const {Client}=M.createRequire(p.resolve(process.cwd(),'backend/package.json'))('pg');const {createPrimaryClientFactory}=require('./backend/src/services/sandboxKeyControlPlane');
const {createSandboxProvisionClient}=require('./scripts/sandbox-provision-client.cjs');
const {provisionSandbox}=require('./scripts/getprio-sandbox-provisioner.cjs');let input='';
process.stdin.setEncoding('utf8');process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{
 let admin,production;try{const v=JSON.parse(input);const sandboxClient=connectionString=>v.clusterMode==='separate'?createSandboxProvisionClient({connectionString,Client,timeoutMs:30000}):createPrimaryClientFactory({connectionString,Client,timeoutMs:30000})();admin=sandboxClient(v.adminUrl);
 production=createPrimaryClientFactory({connectionString:v.productionUrl,Client,timeoutMs:30000})();
 await admin.connect();await production.connect();const targetUrl=new URL(v.adminUrl);targetUrl.pathname='/getprio_sandbox';
 await provisionSandbox({admin,production,productionDatabaseFingerprint:v.db,productionRoleFingerprint:v.role,
 ...(v.clusterMode==='separate'?{clusterMode:'separate',sandboxClusterFingerprint:v.sandboxClusterFingerprint}:{}),
 persistMarker:async()=>true,connectTarget:async()=>{const c=sandboxClient(targetUrl.href);await c.connect();return c;}});
 const a=(await admin.query(`SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
 (SELECT oid::text FROM pg_catalog.pg_database WHERE datname='getprio_sandbox') AS sandbox_id,
 (SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname='getprio_sandbox_owner') AS owner_id,
 (SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname='getprio_sandbox_runtime') AS runtime_id`)).rows[0];
 const b=(await production.query(`SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
 oid::text AS production_id FROM pg_catalog.pg_database WHERE datname=current_database()`)).rows[0];
 const roles=(await (v.clusterMode==='separate'?production:admin).query('SELECT oid::text AS id FROM pg_catalog.pg_roles')).rows;
 const hash=require('node:crypto').createHash;const matches=roles.filter(r=>hash('sha256').update(b.cluster_id+':'+r.id).digest('hex')===v.role);
 if(!a||!b||matches.length!==1||(v.clusterMode==='separate'?a.cluster_id===b.cluster_id:a.cluster_id!==b.cluster_id))throw Error();
 const evidence=v.clusterMode==='separate'
   ?{sandboxClusterId:a.cluster_id,productionClusterId:b.cluster_id,sandboxId:a.sandbox_id,ownerId:a.owner_id,runtimeId:a.runtime_id,productionId:b.production_id,productionRoleId:matches[0].id}
   :{clusterId:a.cluster_id,sandboxId:a.sandbox_id,ownerId:a.owner_id,runtimeId:a.runtime_id,productionId:b.production_id,productionRoleId:matches[0].id};
 await admin.end();admin=null;await production.end();production=null;process.stdout.write(JSON.stringify(evidence),()=>process.exit(0));
 }catch{try{if(admin)await admin.end();if(production)await production.end()}catch{}process.exit(1)}});"""


def protected(path, directory, private=False):
    info = os.lstat(path)
    if (stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_mode & (0o077 if private else 0o022) or
            (not stat.S_ISDIR(info.st_mode) if directory else not stat.S_ISREG(info.st_mode)) or
            (not directory and info.st_nlink != 1)):
        raise ValueError('unsafe protected path')
    return info


def ancestors(path):
    for item in reversed((path, *path.parents)):
        protected(item, True)


def read_protected(path, limit, private=False):
    before = protected(path, False, private=private)
    if before.st_size > limit: raise ValueError('protected file too large')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino, opened.st_size) != (before.st_dev, before.st_ino, before.st_size): raise ValueError('protected file changed')
        data = os.read(fd, limit + 1)
        if len(data) != opened.st_size: raise ValueError('protected file changed')
        return data
    finally: os.close(fd)


def file_sha256(path, maximum):
    before = protected(path, False)
    if before.st_size > maximum: raise ValueError('protected file too large')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        identity = lambda item: (item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns, item.st_ctime_ns)
        if identity(opened) != identity(before): raise ValueError('protected file changed')
        digest = hashlib.sha256(); total = 0
        while True:
            chunk = os.read(fd, 1024 * 1024)
            if not chunk: break
            total += len(chunk); digest.update(chunk)
        if total != opened.st_size or identity(os.fstat(fd)) != identity(opened): raise ValueError('protected file changed')
        return digest.hexdigest()
    finally: os.close(fd)


def tree_digest(directory, owner=0):
    root = pathlib.Path(directory); digest = hashlib.sha256(); count = 0
    def fail_walk(error): raise error
    for parent, dirs, files in os.walk(root, followlinks=False, onerror=fail_walk):
        dirs.sort(); files.sort()
        for name in dirs + files:
            item = pathlib.Path(parent) / name; info = os.lstat(item)
            if (stat.S_ISLNK(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022 or
                    (not stat.S_ISDIR(info.st_mode) if name in dirs else not stat.S_ISREG(info.st_mode)) or
                    (name in files and info.st_nlink != 1)): raise ValueError('unsafe source tree')
            relative = os.fsencode(str(item.relative_to(root)))
            digest.update((b'D' if name in dirs else b'F') + len(relative).to_bytes(4, 'big') + relative)
            if name in files:
                fd = os.open(item, os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    opened = os.fstat(fd)
                    identity = lambda x: (x.st_dev, x.st_ino, x.st_size, x.st_mtime_ns, x.st_ctime_ns)
                    if identity(opened) != identity(info): raise ValueError('source changed')
                    digest.update(info.st_size.to_bytes(8, 'big'))
                    while True:
                        chunk = os.read(fd, 1024 * 1024)
                        if not chunk: break
                        digest.update(chunk)
                    if identity(os.fstat(fd)) != identity(opened): raise ValueError('source changed')
                finally: os.close(fd)
            count += 1
            if count > 200000: raise ValueError('source tree too large')
    return digest.hexdigest()


def closure_digest():
    trees = [ROOT / 'backend', ROOT / 'scripts', ROOT / 'database']
    if os.path.lexists(ROOT / 'node_modules'): trees.append(ROOT / 'node_modules')
    parts = []
    for tree in trees:
        ancestors(tree); parts.append(tree_digest(tree))
    for name in ('package.json', 'package-lock.json'):
        parts.append(hashlib.sha256(read_protected(ROOT / name, 8 * 1024 * 1024)).hexdigest())
    return hashlib.sha256(''.join(parts).encode('ascii')).hexdigest()


def verify_lock(fd):
    if not isinstance(fd, int) or fd < 3: raise ValueError('inherited lock required')
    named = protected(LOCK, False, private=True); opened = os.fstat(fd)
    if (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino): raise ValueError('lock identity changed')
    # Linux fdinfo for the inherited open file description must report an
    # exclusive advisory flock. Path identity alone is not lock ownership.
    with open('/proc/self/fdinfo/' + str(fd), 'r', encoding='ascii') as handle:
        info = handle.read(16384)
    if not re.search(r'^lock:\s*\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+', info, re.MULTILINE): raise ValueError('exclusive lock unavailable')
    marker = protected(PENDING, False, private=True)
    if stat.S_IMODE(marker.st_mode) != 0o600: raise ValueError('unsafe pending marker')
    return (opened.st_dev, opened.st_ino, marker.st_dev, marker.st_ino)


def bridge_context(fd, lock_identity):
    """Caller has already authenticated host, closure and the held lock."""
    for binary in (pathlib.Path('/usr/bin/systemctl'), pathlib.Path('/usr/bin/nsenter')):
        ancestors(binary.parent)
        protected(binary, False)
    output = subprocess.run(['/usr/bin/systemctl', 'show', 'getprio-sandbox-db.service', '--property=MainPID', '--value'],
        env={'PATH':'/usr/bin:/bin', 'HOME':'/nonexistent', 'LC_ALL':'C'}, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True).stdout.decode('ascii').strip()
    if not re.fullmatch(r'[1-9]\d*', output, flags=re.ASCII) or verify_lock(fd) != lock_identity:
        raise ValueError('Sandbox database service unavailable')
    source = ROOT / 'scripts/sandbox-bridge-supervisor.py'
    data = read_protected(source, 1024 * 1024)
    spec = importlib.util.spec_from_loader('sandbox_bridge_supervisor', loader=None)
    module = importlib.util.module_from_spec(spec)
    exec(compile(data, str(source), 'exec'), module.__dict__)
    return module.provision_bridge(helper=SimpleNamespace(verify_lock=verify_lock), fd=fd, lock_identity=lock_identity, db_pid=int(output))


def publish_receipt(path, receipt):
    directory = protected(path.parent, True, private=True)
    dirfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(dirfd)
        if (opened.st_dev, opened.st_ino) != (directory.st_dev, directory.st_ino): raise ValueError('receipt directory changed')
        fd = os.open(path.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dirfd)
        try:
            data = json.dumps(receipt, separators=(',', ':')).encode('ascii')
            view = memoryview(data)
            while view:
                count = os.write(fd, view)
                if count <= 0: raise ValueError('receipt write failed')
                view = view[count:]
            os.fsync(fd)
        finally: os.close(fd)
        os.fsync(dirfd)
    finally: os.close(dirfd)


def validate_evidence(raw, cluster_mode='same', sandbox_cluster_fingerprint=None):
    invalid_evidence = 'invalid evidence'
    if len(raw) > 4096: raise ValueError(invalid_evidence)
    result = json.loads(raw)
    if cluster_mode == 'separate':
        keys = ('sandboxClusterId', 'productionClusterId', 'sandboxId', 'ownerId', 'runtimeId', 'productionId', 'productionRoleId')
        if (not isinstance(result, dict) or tuple(result) != keys or
                any(not isinstance(result[k], str) or not re.fullmatch(r'[1-9]\d{0,19}', result[k], flags=re.ASCII) for k in keys)):
            raise ValueError(invalid_evidence)
        sandbox_cluster, production_cluster = result['sandboxClusterId'], result['productionClusterId']
        fingerprint = lambda value: hashlib.sha256((production_cluster + ':' + value).encode('ascii')).hexdigest()
        if (sandbox_cluster == production_cluster or not isinstance(sandbox_cluster_fingerprint, str) or
                hashlib.sha256(sandbox_cluster.encode('ascii')).hexdigest() != sandbox_cluster_fingerprint or
                fingerprint(result['productionId']) != PROD_DB or fingerprint(result['productionRoleId']) != PROD_ROLE or
                result['ownerId'] == result['runtimeId']):
            raise ValueError('evidence mismatch')
        return result
    if cluster_mode != 'same': raise ValueError('invalid cluster mode')
    keys = ('clusterId', 'sandboxId', 'ownerId', 'runtimeId', 'productionId', 'productionRoleId')
    if not isinstance(result, dict) or tuple(result) != keys or any(not isinstance(result[k], str) or not re.fullmatch(r'\d{1,20}', result[k], flags=re.ASCII) for k in keys): raise ValueError(invalid_evidence)
    fingerprint = lambda value: hashlib.sha256((result['clusterId'] + ':' + value).encode('ascii')).hexdigest()
    if (fingerprint(result['productionId']) != PROD_DB or fingerprint(result['productionRoleId']) != PROD_ROLE or
            result['sandboxId'] == result['productionId'] or len({result['ownerId'], result['runtimeId'], result['productionRoleId']}) != 3):
        raise ValueError('evidence mismatch')
    return result


def main():
    if os.geteuid() != 0 or sys.argv[1:] != ['--writers-independently-frozen']:
        raise ValueError('root and independently verified freeze required')
    if pathlib.Path(os.path.realpath(__file__)) != ROOT / 'scripts/getprio-sandbox-provision-operator.py': raise ValueError('operator path mismatch')
    for directory in (ROOT, LOCK.parent, MANIFEST.parent, NODE.parent): ancestors(directory)
    protected(LOCK.parent, True, private=True); protected(MANIFEST.parent, True, private=True)
    fd_text = os.environ.get('GETPRIO_RUNTIME_LOCK_FD', '')
    if not re.fullmatch(r'[1-9][0-9]*', fd_text): raise ValueError('inherited lock required')
    fd = int(fd_text); lock_identity = verify_lock(fd)
    if read_protected(LOCK.parent / 'installation.complete', 128, private=True) != b'getprio-runtime-lock-v1\n' or os.path.lexists(LOCK.parent / 'installation.pending'):
        raise ValueError('lock installation incomplete')
    if hashlib.sha256(read_protected(pathlib.Path('/etc/machine-id'), 4096)).hexdigest() != MACHINE_SHA256: raise ValueError('host identity mismatch')
    if file_sha256(NODE, 256 * 1024 * 1024) != NODE_SHA256: raise ValueError('node identity mismatch')
    manifest = json.loads(read_protected(MANIFEST, 16384, private=True))
    if (not isinstance(manifest, dict) or set(manifest) not in ({'adminUrl','productionUrl','sourceDigest','release'},
            {'adminUrl','productionUrl','sourceDigest','release','clusterMode','sandboxClusterFingerprint'}) or
            not all(isinstance(x, str) and x for x in manifest.values()) or (not re.fullmatch(r'[a-f0-9]{64}', manifest['sourceDigest']) or not re.fullmatch(r'[a-f0-9]{40}', manifest['release']))): raise ValueError('invalid manifest')
    cluster_mode = manifest.get('clusterMode', 'same')
    if cluster_mode not in ('same', 'separate') or (cluster_mode == 'same' and 'clusterMode' in manifest) or (cluster_mode == 'separate' and not re.fullmatch(r'[a-f0-9]{64}', manifest.get('sandboxClusterFingerprint', ''))):
        raise ValueError('invalid cluster mode')
    for key in ('adminUrl', 'productionUrl'):
        parsed = urlsplit(manifest[key])
        if (parsed.scheme not in ('postgres', 'postgresql') or parsed.hostname not in ('127.0.0.1', '::1') or
                parsed.query or parsed.fragment): raise ValueError('database must be local')
    if urlsplit(manifest['adminUrl']).path != '/postgres': raise ValueError('admin database mismatch')
    if closure_digest() != manifest['sourceDigest'] or verify_lock(fd) != lock_identity: raise ValueError('preflight changed')
    receipt_path = MANIFEST.parent / 'provision-receipt.json'
    if os.path.lexists(receipt_path): raise ValueError('receipt already exists')
    child_input = {'adminUrl':manifest['adminUrl'], 'productionUrl':manifest['productionUrl'], 'db':PROD_DB, 'role':PROD_ROLE}
    if cluster_mode == 'separate': child_input.update({'clusterMode':cluster_mode, 'sandboxClusterFingerprint':manifest['sandboxClusterFingerprint']})
    input_data = json.dumps(child_input).encode()
    bridge = bridge_context(fd, lock_identity) if cluster_mode == 'separate' else contextlib.nullcontext()
    with bridge:
        result = subprocess.run([str(NODE), '-e', JS], cwd=ROOT, env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'}, input=input_data,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=240, check=True, pass_fds=(fd,))
    evidence = validate_evidence(result.stdout, cluster_mode, manifest.get('sandboxClusterFingerprint'))
    if closure_digest() != manifest['sourceDigest'] or verify_lock(fd) != lock_identity: raise ValueError('outcome requires review')
    receipt = {'version':2 if cluster_mode == 'separate' else 1, 'release':manifest['release'], 'sourceDigest':manifest['sourceDigest'],
               'productionDatabaseFingerprint':PROD_DB, 'productionRoleFingerprint':PROD_ROLE,
               'markerDev':lock_identity[2], 'markerIno':lock_identity[3], **evidence}
    if cluster_mode == 'separate': receipt['sandboxClusterFingerprint'] = manifest['sandboxClusterFingerprint']
    publish_receipt(receipt_path, receipt)
    if verify_lock(fd) != lock_identity: raise ValueError('outcome requires review')
    print('Sandbox database provisioned; operation remains pending independent review.')
    # Return nonzero intentionally so the merged wrapper preserves its marker.
    return 75


if __name__ == '__main__':
    try: sys.exit(main())
    except Exception:
        print('Sandbox provisioning refused or incomplete; preserve pending state for review.', file=sys.stderr)
        sys.exit(75)

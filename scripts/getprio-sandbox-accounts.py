#!/usr/bin/env python3
"""Create only new sandbox service accounts under the shared writer lock.

This does not install units, modify existing accounts or enable a deployment.
Partial results and the pending marker are retained for independent review.
"""
import grp
import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import re
import stat
import subprocess
import sys

ROOT = pathlib.Path('/var/www/getprio-sandbox')
MANIFEST = pathlib.Path('/root/getprio-sandbox-provision/accounts.json')
GROUPADD = pathlib.Path('/usr/sbin/groupadd')
USERADD = pathlib.Path('/usr/sbin/useradd')
NOLOGIN = pathlib.Path('/usr/sbin/nologin')
INVALID_MANIFEST = 'invalid manifest'
NO_HOME = '/nonexistent'
GROUPS = ('getprio-sandbox-db', 'getprio-sandbox-control', 'getprio-sandbox-web')
USERS = (('getprio-sandbox-db','getprio-sandbox-db'), ('getprio-sandbox-control','getprio-sandbox-control'),
         ('getprio-sandbox','getprio-sandbox-control'), ('getprio-sandbox-ingress','getprio-sandbox-web'))


def bootstrap_guard():
    for item in (pathlib.Path('/'), pathlib.Path('/var'), pathlib.Path('/var/www'), ROOT, ROOT/'scripts'):
        info=os.lstat(item)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022: raise ValueError('unsafe operator path')
    path=ROOT/'scripts/getprio-sandbox-provision-operator.py'; info=os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1: raise ValueError('unsafe lock helper')
    spec=importlib.util.spec_from_file_location('sandbox_provision_guard',path)
    if spec is None or spec.loader is None: raise ValueError('lock helper unavailable')
    helper=importlib.util.module_from_spec(spec); spec.loader.exec_module(helper)
    return helper


def parse_manifest(raw):
    def unique(pairs):
        value={}
        for key,item in pairs:
            if key in value: raise ValueError('duplicate manifest key')
            value[key]=item
        return value
    value=json.loads(raw,object_pairs_hook=unique)
    if (not isinstance(value,dict) or set(value) != {'sourceDigest','release','groupaddSha256','useraddSha256','nologinSha256'} or
            not all(isinstance(item,str) for item in value.values())): raise ValueError(INVALID_MANIFEST)
    for key in ('sourceDigest','groupaddSha256','useraddSha256','nologinSha256'):
        if not re.fullmatch(r'[a-f0-9]{64}',value[key]): raise ValueError(INVALID_MANIFEST)
    if not re.fullmatch(r'[a-f0-9]{40}',value['release']): raise ValueError(INVALID_MANIFEST)
    return value


def require_absent():
    for name in GROUPS:
        try: grp.getgrnam(name)
        except KeyError: continue
        raise ValueError('sandbox group already exists')
    for name,_ in USERS:
        try: pwd.getpwnam(name)
        except KeyError: continue
        raise ValueError('sandbox user already exists')


def validate_context():
    if os.geteuid()!=0 or sys.argv[1:]!=['--writers-independently-frozen']: raise ValueError('root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__)) != ROOT/'scripts/getprio-sandbox-accounts.py': raise ValueError('operator path mismatch')
    helper=bootstrap_guard()
    for directory in (ROOT, MANIFEST.parent, USERADD.parent, helper.LOCK.parent): helper.ancestors(directory)
    helper.protected(MANIFEST.parent,True,private=True)
    fd_text=os.environ.get('GETPRIO_RUNTIME_LOCK_FD','')
    if not re.fullmatch(r'[1-9]\d*',fd_text,flags=re.ASCII): raise ValueError('inherited lock required')
    fd=int(fd_text); identity=helper.verify_lock(fd)
    if (helper.read_protected(helper.LOCK.parent/'installation.complete',128,private=True)!=b'getprio-runtime-lock-v1\n' or
            os.path.lexists(helper.LOCK.parent/'installation.pending')): raise ValueError('lock installation incomplete')
    if hashlib.sha256(helper.read_protected(pathlib.Path('/etc/machine-id'),4096)).hexdigest()!=helper.MACHINE_SHA256: raise ValueError('host identity mismatch')
    manifest=parse_manifest(helper.read_protected(MANIFEST,8192,private=True))
    for binary,key in ((GROUPADD,'groupaddSha256'),(USERADD,'useraddSha256'),(NOLOGIN,'nologinSha256')):
        if helper.file_sha256(binary,64*1024*1024)!=manifest[key]: raise ValueError('executable identity mismatch')
    if helper.closure_digest()!=manifest['sourceDigest']: raise ValueError('source identity mismatch')
    return helper, fd, identity, manifest


def create_groups(helper, fd, identity, env):
    for name in GROUPS:
        if helper.verify_lock(fd)!=identity: raise ValueError('lock changed')
        subprocess.run([str(GROUPADD),'--system',name],env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30,check=True,pass_fds=(fd,))
    groups={name:grp.getgrnam(name).gr_gid for name in GROUPS}
    if (any(gid<=0 or grp.getgrgid(gid).gr_name!=name for name,gid in groups.items()) or
            len(set(groups.values()))!=len(groups)): raise ValueError('group identity invalid')
    return groups


def create_users(helper, fd, identity, env, groups):
    for name,group in USERS:
        if helper.verify_lock(fd)!=identity: raise ValueError('lock changed')
        subprocess.run([str(USERADD),'--system','--no-create-home','--home-dir',NO_HOME,'--shell',str(NOLOGIN),'--gid',group,name],env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30,check=True,pass_fds=(fd,))
    users={}
    shadow=helper.read_protected(pathlib.Path('/etc/shadow'),8*1024*1024).decode('utf8').splitlines()
    for name,group in USERS:
        account=pwd.getpwnam(name)
        entries=[line.split(':') for line in shadow if line.startswith(name+':')]
        if (account.pw_uid<=0 or account.pw_gid!=groups[group] or account.pw_dir!=NO_HOME or account.pw_shell!=str(NOLOGIN) or
                pwd.getpwuid(account.pw_uid).pw_name!=name or set(os.getgrouplist(name,account.pw_gid))!={account.pw_gid} or
                len(entries)!=1 or len(entries[0])<2 or not entries[0][1].startswith(('!','*'))): raise ValueError('user identity invalid')
        users[name]=account.pw_uid
    return users


def main():
    helper, fd, identity, manifest = validate_context()
    receipt=MANIFEST.parent/'accounts-receipt.json'
    if os.path.lexists(receipt): raise ValueError('account receipt already exists')
    require_absent()
    env={'PATH':'/usr/sbin:/usr/bin:/bin','HOME':NO_HOME,'LC_ALL':'C'}
    groups = create_groups(helper, fd, identity, env)
    users = create_users(helper, fd, identity, env, groups)
    if len(set(users.values()))!=len(users) or helper.verify_lock(fd)!=identity or helper.closure_digest()!=manifest['sourceDigest']:
        raise ValueError('account outcome requires review')
    helper.publish_receipt(receipt,{'version':1,'release':manifest['release'],'sourceDigest':manifest['sourceDigest'],
                                   'groups':groups,'users':users,'markerDev':identity[2],'markerIno':identity[3]})
    if helper.verify_lock(fd)!=identity: raise ValueError('account outcome requires review')
    print('Sandbox accounts created; operation remains pending independent review.')
    return 75


if __name__=='__main__':
    try: sys.exit(main())
    except Exception:
        print('Sandbox account setup refused or incomplete; preserve pending state.',file=sys.stderr)
        sys.exit(75)

"""Held checkpoint primitives; caller authenticates source, receipts and lock."""
import json
import os
import re
import secrets
import stat

CHECKPOINT='sandbox-completion.json'
PENDING='operation.pending'
RECEIPTS={'accounts','provision','runtime'}
RENEWAL_PREFIX=b'sandbox-renewal-v1:'


def canonical(value):
    if (not isinstance(value,dict) or set(value)!={'version','release','sourceDigest','markerDev','markerIno','receipts'} or
            type(value['version']) is not int or value['version']!=1 or
            not isinstance(value['release'],str) or not re.fullmatch(r'[a-f0-9]{40}',value['release']) or
            not isinstance(value['sourceDigest'],str) or not re.fullmatch(r'[a-f0-9]{64}',value['sourceDigest']) or
            type(value['markerDev']) is not int or value['markerDev']<0 or type(value['markerIno']) is not int or value['markerIno']<=0 or
            not isinstance(value['receipts'],dict) or set(value['receipts'])!=RECEIPTS or
            not all(isinstance(v,str) and re.fullmatch(r'[a-f0-9]{64}',v) for v in value['receipts'].values())):
        raise ValueError('invalid completion evidence')
    return json.dumps(value,sort_keys=True,separators=(',',':')).encode()


def private_file(directory,name,owner):
    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=directory)
    try:
        before=os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid!=owner or stat.S_IMODE(before.st_mode)!=0o600 or
                before.st_nlink!=1 or before.st_size>4096): raise ValueError('unsafe checkpoint file')
        data=os.read(fd,4097); after=os.fstat(fd)
        if (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns)!=(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns) or len(data)!=before.st_size:
            raise ValueError('checkpoint changed')
        return before,data
    finally: os.close(fd)


def directory_fd(path,owner):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    info=os.fstat(fd)
    if info.st_uid!=owner or stat.S_IMODE(info.st_mode)!=0o700:
        os.close(fd); raise ValueError('unsafe checkpoint directory')
    return fd


def create_file(directory,name,data):
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory)
    try:
        remaining=memoryview(data)
        while remaining:
            n=os.write(fd,remaining)
            if n<=0: raise OSError('short write')
            remaining=remaining[n:]
        os.fsync(fd)
        return os.fstat(fd)
    finally: os.close(fd)


def complete(lock_fd, path, verify, accept, evidence, *, owner=0, operation_id=None):
    """Durably checkpoint previously verified evidence then remove only its marker."""
    identity=verify(lock_fd); data=canonical(evidence)
    if accept(evidence) is not True: raise ValueError('evidence mismatch')
    directory=directory_fd(path,owner)
    try:
        marker,marker_raw=private_file(directory,PENDING,owner)
        if (marker.st_dev,marker.st_ino)!=identity[2:]: raise ValueError('marker changed')
        if marker_raw.startswith(RENEWAL_PREFIX):
            if (not isinstance(operation_id,str) or not re.fullmatch(r'[a-f0-9]{64}',operation_id) or
                    marker_raw!=RENEWAL_PREFIX+operation_id.encode('ascii')+b'\n'): raise ValueError('renewal identity mismatch')
        elif operation_id is not None: raise ValueError('unexpected renewal identity')
        if (evidence['markerDev'],evidence['markerIno'])!=identity[2:]:
            try: _,existing=private_file(directory,CHECKPOINT,owner)
            except FileNotFoundError: raise ValueError('initial marker mismatch')
            if existing!=data: raise ValueError('different checkpoint')
        temp='.sandbox-completion-'+secrets.token_hex(16)
        temp_info=create_file(directory,temp,data)
        try:
            os.link(temp,CHECKPOINT,src_dir_fd=directory,dst_dir_fd=directory,follow_symlinks=False)
            os.unlink(temp,dir_fd=directory)
            os.fsync(directory)
        except FileExistsError:
            current=os.stat(temp,dir_fd=directory,follow_symlinks=False)
            if (current.st_dev,current.st_ino)!=(temp_info.st_dev,temp_info.st_ino): raise ValueError('temporary checkpoint changed')
            os.unlink(temp,dir_fd=directory)
            _,existing=private_file(directory,CHECKPOINT,owner)
            if existing!=data: raise ValueError('different checkpoint')
            os.fsync(directory)
        if verify(lock_fd)!=identity or accept(evidence) is not True: raise ValueError('lock or evidence changed')
        current,current_raw=private_file(directory,PENDING,owner)
        if (current.st_dev,current.st_ino)!=(marker.st_dev,marker.st_ino) or current_raw!=marker_raw: raise ValueError('marker changed')
        os.unlink(PENDING,dir_fd=directory); os.fsync(directory)
    finally: os.close(directory)


def begin(lock_fd,path,verify_lock,accept,*,owner=0):
    """Verify checkpoint against live receipts, then create a new pending marker."""
    lock_identity=verify_lock(lock_fd)
    directory=directory_fd(path,owner)
    try:
        _,raw=private_file(directory,CHECKPOINT,owner)
        value=json.loads(raw)
        if canonical(value)!=raw or accept(value) is not True: raise ValueError('checkpoint rejected')
        if verify_lock(lock_fd)!=lock_identity: raise ValueError('lock changed')
        operation_id=secrets.token_hex(32)
        marker_data=RENEWAL_PREFIX+operation_id.encode('ascii')+b'\n'
        marker=create_file(directory,PENDING,marker_data)
        os.fsync(directory)
        current,current_raw=private_file(directory,PENDING,owner)
        if (current.st_dev,current.st_ino)!=(marker.st_dev,marker.st_ino) or current_raw!=marker_data or verify_lock(lock_fd)!=lock_identity:
            raise ValueError('marker or lock changed')
        return value,(marker.st_dev,marker.st_ino,operation_id)
    finally: os.close(directory)


if __name__=='__main__':
    raise SystemExit('Sandbox checkpoint is held until a trusted caller is installed.')

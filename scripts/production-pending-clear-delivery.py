#!/usr/bin/env python3
"""Held, authenticated one-operation pending reconciliation delivery."""
import base64, hashlib, os, pathlib, re, select, signal, stat, sys, time, types

MANIFEST = {'production-release-bootstrap.py': 'bc54fe3b70c0ff7ea6f75423a1043f962863c07d80bec6fb8d2eb4ff96fd244b', 'production-release-command.cjs': 'd13674dda9c5c409afcff8a52265b1c50ee4ce0f1b46598317e7ab14a79de33a', 'production-release-entrypoint.cjs': '0512f7ddf599f0113530a763a7ba57d662bb8d028f37ef00022db043c1059867', 'production-release-launcher.cjs': 'b40bb721027af2769591384f3b46291a49ed8d7fbbd870092c1d2486cb1bb269', 'production-runtime-closure.cjs': '1a3a0ef75f885ea4a5e2de698aaf431bd8aaf461c2c48ff6231a2deba417eec3', 'production-deploy-preflight.cjs': 'ded2c6681d47182077182d9f9495ee07c2ef102484491cc83c03748e00a0c865', 'production-static-transaction.cjs': '06ceadbb8946968f30fa1fd10b6025581fe05140725d4cb3d7533c54d18439a0', 'production-release-coordinator.cjs': '3bd75d1bf23ad3c136fa0fe67d1cb8073cb97afe53ca9f2fb732d64473cc598f', 'production-backend-bridge.cjs': '447c66b0d83936a8ab6d9879c0b367d10f107517b83849050135f976c6b4c481', 'production-backend-adapter.py': 'cf5bbf21812940b56c0bbf1484604fe833de2150dd41efac7536747358bae5e3', 'production-release-pm2.py': '741924147218b138e544143dd6c96c5e6b197efab44cad3c505d5285f6356a1d', 'production-source-stage.py': 'f4c037ac35ffe40b920c767791be783fb8c4c17f650444050399e97a873b169e', 'production-static-stage.py': '3fd12ebf4cd4e557e88361a4da46fad38bddb7353fff8606efe263c4f3c76de1', 'production-stage-verifier.py': 'edb6c34979e460ac593468f6e298ce8b6bdf225ae915baaff7f28b2fd48ac2f4', 'maintenance-622-bounded.py': '0715bd85629e923a9e451ec2748002370caa534283b452ec94a95353a0bd743a', 'production-source-install.py': '902063b57d4241846493c211f499d542aa939774e674aa6248f6bac11907281a', 'production-source-bundle-import.py': '3e455ba100cc77156d19dfdb1e64fc1bd1e12c8afd92144fbafe2c1e109ecedc', 'production-source-baseline-init.py': '8033668f4d6880192db9b77dbb706322d78da89237fa5d11fb42ace18e30da2e', 'production-source-install-recovery.py': '422ba0f661b34a1c99acecf3bb6c176fff7643b3baab05533ce4537a0e9fe966'}

INSTALLATION_PENDING='installation.pending'
NODE='/usr/bin/node'
PROC='/proc'
SOCKET='socket:['
SYSTEMCTL='/usr/bin/systemctl'
WATCHER_CHANGED='watcher interpreter changed'

def verify_listener(proc,pid,procstat,root):
    import os,pathlib,stat
    sockpath=pathlib.Path('/root/.pm2/rpc.sock');sockinfo=sockpath.lstat()
    if not stat.S_ISSOCK(sockinfo.st_mode) or sockinfo.st_uid!=0:raise ValueError('PM2 socket unavailable')
    entries=[line.split() for line in pathlib.Path('/proc/net/unix').read_text().splitlines()[1:]]
    sockets=[x[6] for x in entries if len(x)>=8 and x[7]==str(sockpath)]
    if len(sockets)!=1:raise ValueError('PM2 socket identity unavailable')
    def links(process):
     result=[]
     for item in (process/'fd').iterdir():
      try:result.append(os.readlink(item))
      except FileNotFoundError:pass
     return result
    if SOCKET+sockets[0]+']' not in links(proc):raise ValueError('PM2 socket owner mismatch')
    inodes=[]
    for net in ('/proc/net/tcp','/proc/net/tcp6'):
     for line in pathlib.Path(net).read_text().splitlines()[1:]:
      item=line.split()
      if item[1].split(':')[1]=='1388' and item[3]=='0A':inodes.append(item[9])
    if len(inodes)!=1:raise ValueError('listener unavailable')
    listener=[]
    for candidate in pathlib.Path(PROC).iterdir():
     if not candidate.name.isdigit():continue
     try:
      if SOCKET+inodes[0]+']' in links(candidate):listener.append(candidate)
     except (FileNotFoundError,ProcessLookupError):pass
    if len(listener)!=1:raise ValueError('listener owner unavailable')
    app=listener[0]; appstat=procstat(app);appstart=appstat[19]
    if (app/'status').read_text().split('Uid:',1)[1].split()[0]!='0' or b'node' not in (app/'cmdline').read_bytes():raise ValueError('listener identity mismatch')
    if os.path.realpath(app/'exe')!=os.path.realpath(NODE) or os.readlink(app/'cwd') not in (str(root),str(root/'backend')):raise ValueError('listener executable mismatch')
    parent=int(appstat[1]);ancestors=set()
    while parent>1 and parent not in ancestors:
     ancestors.add(parent);parent=int(procstat(pathlib.Path(PROC)/str(parent))[1])
    if pid not in ancestors:raise ValueError('listener ancestry mismatch')
    return sockpath,sockinfo,sockets,inodes,app,appstart,links


def verify_package_state(procstat,lock):
    import hashlib,os,pathlib,stat,subprocess
    for n in ('apt-daily.service','apt-daily-upgrade.service'):
     r=subprocess.run([SYSTEMCTL,'is-active',n],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10,text=True)
     if r.stdout.strip()!='inactive':raise ValueError('package service active')
    for n in ('/var/lib/dpkg/lock','/var/lib/dpkg/lock-frontend','/var/lib/apt/lists/lock','/var/cache/apt/archives/lock'):
     if subprocess.run(['/usr/bin/fuser',n],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10).returncode!=1:raise ValueError('package lock active')
    watcherfile=pathlib.Path('/usr/share/unattended-upgrades/unattended-upgrade-shutdown');wi=watcherfile.lstat()
    if not stat.S_ISREG(wi.st_mode) or wi.st_uid!=0 or wi.st_mode&0o022:raise ValueError('unsafe watcher')
    watcher_pid=subprocess.run([SYSTEMCTL,'show','unattended-upgrades.service','--property=MainPID','--value'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10,text=True).stdout.strip()
    if not watcher_pid.isdigit() or int(watcher_pid)<=1:raise ValueError('package watcher unavailable')
    def watcher_exe(p):
     f=os.open(p/'exe',os.O_RDONLY)
     try:
      item=os.fstat(f)
      if not stat.S_ISREG(item.st_mode) or item.st_uid!=0 or item.st_mode&0o022 or item.st_size>134217728:raise ValueError('unsafe watcher interpreter')
      h=hashlib.sha256();total=0
      while True:
       chunk=os.read(f,65536)
       if not chunk:break
       total+=len(chunk)
       if total>item.st_size:raise ValueError(WATCHER_CHANGED)
       h.update(chunk)
      after=os.fstat(f)
      if total!=item.st_size or (after.st_dev,after.st_ino,after.st_size)!=(item.st_dev,item.st_ino,item.st_size):raise ValueError(WATCHER_CHANGED)
      if h.hexdigest()!='1643dacd9feaedc58f3cc581e4d22577dfe25c09b10282936186ccf0f2e61118':raise ValueError(WATCHER_CHANGED)
      return (item.st_dev,item.st_ino)
     finally:os.close(f)
    watcher_seen=None;watcher_binary=None
    for p in pathlib.Path(PROC).iterdir():
     if not p.name.isdigit() or int(p.name) in (os.getpid(),os.getppid()):continue
     try:
      args=(p/'cmdline').read_bytes().split(b'\0');cmd=b' '.join(args)
      watcher=(p.name==watcher_pid and [x for x in args if x]==[b'/usr/bin/python3',b'/usr/share/unattended-upgrades/unattended-upgrade-shutdown',b'--wait-for-signal'] and procstat(p)[0]=='S' and procstat(p)[1]=='1' and (p/'status').read_text().split('Uid:',1)[1].split()[0]=='0')
      if watcher:watcher_seen=procstat(p)[19];watcher_binary=watcher_exe(p)
      if not watcher and any(x in cmd for x in (b'apt-get',b'unattended-upgrade',b'/usr/bin/dpkg',b'production-fetch-release.py',b'production-release-command.cjs',b'production-upgrade-delivery.py')):raise ValueError('competing writer')
     except (FileNotFoundError,ProcessLookupError):pass
    if os.statvfs(lock).f_bavail*os.statvfs(lock).f_frsize < 1024**3:raise ValueError('insufficient space')
    wp=pathlib.Path(PROC)/watcher_pid;wa=[x for x in (wp/'cmdline').read_bytes().split(b'\0') if x];ws=procstat(wp)
    if watcher_seen is None or ws[19]!=watcher_seen or ws[0]!='S' or ws[1]!='1' or watcher_exe(wp)!=watcher_binary or wa!=[b'/usr/bin/python3',b'/usr/share/unattended-upgrades/unattended-upgrade-shutdown',b'--wait-for-signal'] or subprocess.run([SYSTEMCTL,'show','unattended-upgrades.service','--property=MainPID','--value'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10,text=True).stdout.strip()!=watcher_pid:raise ValueError('package watcher changed')


def read_verified(path,limit,private=False):
    import os,stat
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
     i=os.fstat(fd)
     if not stat.S_ISREG(i.st_mode) or i.st_uid!=0 or i.st_nlink!=1 or i.st_mode&0o022 or (private and stat.S_IMODE(i.st_mode)!=0o600) or i.st_size>limit:raise ValueError('unsafe file')
     with os.fdopen(os.dup(fd),'rb') as f:data=f.read(limit+1)
     if len(data)!=i.st_size:raise ValueError('changed file')
     return data
    finally:os.close(fd)


def verify_locked(fd, identifier, initializer):
    import fcntl,hashlib,importlib.util,json,os,pathlib,stat,subprocess,sys
    sys.dont_write_bytecode=True
    lock=pathlib.Path('/root/getprio-runtime-lock');stage=pathlib.Path('/root/getprio-host-stage');root=pathlib.Path('/var/www/getprio');target='2066773a7aeeaec0d671209df60b85045f09f3dc'
    for d in (pathlib.Path('/'),pathlib.Path('/root'),lock,stage,pathlib.Path('/var'),pathlib.Path('/var/www'),root):
     i=d.lstat()
     if not stat.S_ISDIR(i.st_mode) or i.st_uid!=0 or i.st_mode&(0o077 if d in (lock,stage) else 0o022):raise ValueError('unsafe directory')
    if hashlib.sha256(read_verified(pathlib.Path('/etc/machine-id'),128)).hexdigest()!='a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94':raise ValueError('host mismatch')
    if hashlib.sha256(read_verified(stage/'production-host-install.py',4194304)).hexdigest()!='dee5724142ba8d1b7ebfadd7ab7a6a648c5fd8031b8ae229c1ee468d7ba87543':raise ValueError('stage mismatch')
    for name,digest in MANIFEST.items():
     if hashlib.sha256(read_verified(lock/name,4194304)).hexdigest()!=digest:raise ValueError('program mismatch')
    if hashlib.sha256(read_verified(lock/'getprio-runtime-lock.py',1048576)).hexdigest()!='632931590d559211a09e040824ee66bb658229d976da98023834e93c52c33caf':raise ValueError('wrapper mismatch')
    if read_verified(lock/'installation.complete',128,True)!=b'getprio-runtime-lock-v1\n' or os.path.lexists(lock/INSTALLATION_PENDING):raise ValueError('installation state')
    pending=lock/'operation.pending';pending_info=pending.lstat();pending_data=read_verified(pending,1024,True)
    if not pending_data:raise ValueError('pending unavailable')
    i=os.fstat(fd);n=(lock/'writer.lock').lstat()
    if not stat.S_ISREG(i.st_mode) or i.st_uid!=0 or i.st_nlink!=1 or stat.S_IMODE(i.st_mode)!=0o600 or (i.st_dev,i.st_ino)!=(64769,4933) or (i.st_dev,i.st_ino)!=(n.st_dev,n.st_ino):raise ValueError('lock mismatch')
    if os.path.lexists(lock/INSTALLATION_PENDING) or (pending.lstat().st_dev,pending.lstat().st_ino)!=(pending_info.st_dev,pending_info.st_ino) or read_verified(pending,1024,True)!=pending_data:raise ValueError('pending state changed')
    if read_verified(lock/'production-source-baseline.json',256,True)!=('{"commit":"'+target+'"}').encode():raise ValueError('source baseline mismatch')
    runtime=read_verified(lock/'production-runtime-baseline.json',67108864,True);database=json.loads(read_verified(lock/'production-database-baseline.json',4096,True))
    journal=lock/('upgrade.'+identifier);ji=journal.lstat()
    if not stat.S_ISDIR(ji.st_mode) or ji.st_uid!=0 or stat.S_IMODE(ji.st_mode)!=0o700:raise ValueError('unsafe journal')
    anchor=read_verified(journal/'caller-anchor',128,True);manifest_data=read_verified(journal/'manifest.json',65536,True)
    if len(anchor)!=65 or anchor[-1:]!=b'\n' or hashlib.sha256(manifest_data).hexdigest().encode()!=anchor[:-1] or read_verified(journal/'recovered',128,True)!=b'verified\n' or os.path.lexists(journal/'complete'):raise ValueError('recovery evidence mismatch')
    manifest=json.loads(manifest_data)
    if hashlib.sha256(runtime).hexdigest()!=manifest.get('oldBaseline'):raise ValueError('old baseline mismatch')
    spec=importlib.util.spec_from_file_location('preflight_verifier',lock/'production-stage-verifier.py');v=importlib.util.module_from_spec(spec);spec.loader.exec_module(v)
    v.assert_staged_backend_matches(root,target,root/'backend/src')
    node="const c=require('/root/getprio-runtime-lock/production-runtime-closure.cjs'),d=require('/root/getprio-runtime-lock/production-release-command.cjs');c.assertMatches(d.fixedRoots(),d.protectedRecords(),0,['backend','developer-portal','frontend','platform-dashboard'].map(n=>'/var/www/getprio/'+n))"
    env={'PATH':'/usr/bin:/bin','HOME':'/root','PM2_HOME':'/root/.pm2'}
    subprocess.run([NODE,'-e',node],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=150,check=True)
    pid_data=read_verified(pathlib.Path('/root/.pm2/pm2.pid'),64)
    if not pid_data.strip().isdigit():raise ValueError('PM2 daemon unavailable')
    def procstat(path):return (path/'stat').read_text().rsplit(')',1)[1].split()
    pid=int(pid_data.strip());proc=pathlib.Path(PROC)/str(pid);before=procstat(proc)[19]
    if (proc/'status').read_text().split('Uid:',1)[1].split()[0]!='0' or b'PM2' not in (proc/'cmdline').read_bytes():raise ValueError('PM2 daemon mismatch')
    sockpath,sockinfo,sockets,inodes,app,appstart,links=verify_listener(proc,pid,procstat,root)
    inherited={}
    for item in (app/'environ').read_bytes().split(b'\0'):
     if b'=' in item:
      k,v=item.split(b'=',1);inherited[k.decode('utf8')]=v.decode('utf8')
    if inherited.get('DEPLOY_SHA')!=target:raise ValueError('runtime revision mismatch')
    dbjs="const fs=require('fs'),Module=require('module'),l=require('/root/getprio-runtime-lock/production-release-launcher.cjs');const p=JSON.parse(fs.readFileSync(0,'utf8'));const m=new Module('/root/getprio-runtime-lock/fixture-baseline.cjs',module);m.filename='/root/getprio-runtime-lock/fixture-baseline.cjs';m.paths=[];m._compile(Buffer.from(p.source,'base64').toString('utf8'),m.filename);const effective=l.measureEffectiveEnvironment('/var/www/getprio',p.inherited,require('/var/www/getprio/node_modules/dotenv').parse);m.exports.measureDatabase(effective).then(v=>{if(JSON.stringify(v)!==JSON.stringify(p.database))process.exitCode=1}).catch(()=>process.exitCode=1)"
    subprocess.run([NODE,'-e',dbjs],input=json.dumps({'source':initializer,'inherited':inherited,'database':database}).encode(),env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30,check=True)
    spec=importlib.util.spec_from_file_location('preflight_maintenance',lock/'maintenance-622-bounded.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    if not m.healthy('http://127.0.0.1:5000/api/health',timeout=3,expected_sha=target):raise ValueError('health mismatch')
    verify_package_state(procstat,lock)
    if procstat(proc)[19]!=before or procstat(app)[19]!=appstart or sockpath.lstat().st_ino!=sockinfo.st_ino or SOCKET+sockets[0]+']' not in links(proc) or SOCKET+inodes[0]+']' not in links(app):raise ValueError('runtime changed')
    if os.path.lexists(lock/INSTALLATION_PENDING) or (pending.lstat().st_dev,pending.lstat().st_ino)!=(pending_info.st_dev,pending_info.st_ino) or read_verified(pending,1024,True)!=pending_data or read_verified(lock/'installation.complete',128,True)!=b'getprio-runtime-lock-v1\n':raise ValueError('installation changed')
    endlock=(lock/'writer.lock').lstat();opened=os.fstat(fd)
    if (endlock.st_dev,endlock.st_ino)!=(opened.st_dev,opened.st_ino) or stat.S_IMODE(endlock.st_mode)!=0o600 or endlock.st_uid!=0:raise ValueError('lock changed')
    return True

BOOTSTRAP_SHA = 'bc54fe3b70c0ff7ea6f75423a1043f962863c07d80bec6fb8d2eb4ff96fd244b'
CLEAR_SHA = '2b3bfccb674c2a13512f2c4e3dc639b543cfc94db129559bf3fcb8d9882aaf02'
INITIALIZER_SHA = '9307ffe6e7218f54846337d5e121ee13a4d4341e74082300bc89f1d3a9e7d400'
UPGRADE_DELIVERY_SHA = '0172dd5518c70b09f08f603451c19212450cae117a7ad9672e8837ef45360508'


def checked(data, digest):
    if hashlib.sha256(data).hexdigest() != digest: raise ValueError('program mismatch')
    return data


def decode_file(value, digest):
    if not isinstance(value, str) or len(value)>6*1024*1024: raise ValueError('invalid program')
    data=base64.b64decode(value,validate=True)
    if len(data)>4*1024*1024: raise ValueError('program too large')
    return checked(data,digest)


def unique_object(pairs):
    result={}
    for key,value in pairs:
        if key in result: raise ValueError('duplicate key')
        result[key]=value
    return result


def parse_request(raw):
    import json
    data=json.loads(raw,object_pairs_hook=unique_object)
    if not isinstance(data,dict) or set(data)!={'id','pending','clear','initializer'} or not isinstance(data['id'],str) or not re.fullmatch(r'[a-f0-9]{24}',data['id']): raise ValueError('invalid request')
    pending=data['pending']
    if not isinstance(pending,list) or len(pending)!=3 or any(type(value) is not int or value<0 for value in pending): raise ValueError('invalid pending identity')
    return data,decode_file(data['clear'],CLEAR_SHA),decode_file(data['initializer'],INITIALIZER_SHA)


def read_bootstrap():
    file=pathlib.Path('/root/getprio-runtime-lock/production-release-bootstrap.py')
    fd=os.open(file,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_nlink!=1 or info.st_mode&0o022 or info.st_size>4*1024*1024: raise ValueError('unsafe bootstrap')
        with os.fdopen(os.dup(fd),'rb') as stream:data=stream.read(4*1024*1024+1)
        if len(data)!=info.st_size: raise ValueError('bootstrap changed')
        return checked(data,BOOTSTRAP_SHA)
    finally: os.close(fd)



def stop_verifier(pid,group_ready):
    try:
        if group_ready:os.killpg(pid,signal.SIGKILL)
        else:os.kill(pid,signal.SIGKILL)
    except ProcessLookupError:pass
    end=time.monotonic()+10
    while True:
        try:done,_=os.waitpid(pid,os.WNOHANG)
        except ChildProcessError:break
        if done:break
        if time.monotonic()>=end:raise RuntimeError('verifier cleanup uncertain')
        time.sleep(.05)


def start_verifier(action):
    read_fd,write_fd=os.pipe()
    try: pid=os.fork()
    except BaseException:
        os.close(read_fd);os.close(write_fd);raise
    if pid==0:
        try:
            os.close(read_fd);os.setsid();os.write(write_fd,b'1');os.close(write_fd)
            os._exit(0 if action() is True else 1)
        finally:
            os._exit(1)
    return pid,read_fd,write_fd


def bounded_verify(action, timeout=240):
    # Parent keeps the pending flock; a child can only perform read-only checks.
    if not callable(action) or timeout <= 0: raise ValueError('invalid verifier')
    pid,read_fd,write_fd=start_verifier(action)
    os.close(write_fd);reaped=False;group_ready=False
    try:
        ready,_,_=select.select([read_fd],[],[],10)
        if not ready or os.read(read_fd,1)!=b'1':raise RuntimeError('verifier start uncertain')
        group_ready=True;deadline=time.monotonic()+timeout
        while True:
            try:done,status=os.waitpid(pid,os.WNOHANG)
            except ChildProcessError:
                reaped=True;raise
            if done:
                reaped=True
                if not os.WIFEXITED(status) or os.WEXITSTATUS(status)!=0:raise ValueError('verification unavailable')
                break
            if time.monotonic()>=deadline:raise TimeoutError('verifier timeout; inspect processes')
            time.sleep(.05)
        try:os.killpg(pid,0)
        except ProcessLookupError:return True
        raise RuntimeError('verifier descendants uncertain')
    finally:
        os.close(read_fd)
        if not reaped:stop_verifier(pid,group_ready)

def main():
    if len(sys.argv)!=1 or os.geteuid()!=0 or not sys.flags.isolated: raise ValueError('fixed isolated root required')
    raw=sys.stdin.buffer.read(12*1024*1024+1)
    if len(raw)>12*1024*1024: raise ValueError('request too large')
    request,clear_source,initializer=parse_request(raw)
    fd=int(os.environ.get('GETPRIO_RUNTIME_LOCK_FD','-1'))
    boot=read_bootstrap();scope={'__name__':'verified_bootstrap','__file__':'/root/getprio-runtime-lock/production-release-bootstrap.py'}
    exec(compile(boot,scope['__file__'],'exec'),scope)
    def boundary():
        scope['validate_request'](request['id'],'0'*40,'0'*64,fd)
        scope['validate_lock'](fd)
        return True
    module=types.ModuleType('verified_clear');module.__file__='<verified-clear>'
    exec(compile(clear_source,module.__file__,'exec'),module.__dict__)
    encoded=base64.b64encode(initializer).decode('ascii')
    def verify():return bounded_verify(lambda:verify_locked(fd,request['id'],encoded))
    result=module.reconcile(pathlib.Path('/root/getprio-runtime-lock'),request['id'],boundary,verify,expected_pending=tuple(request['pending']))
    if result!='cleared':raise ValueError('reconciliation unavailable')
    print('cleared')


def prepare(identifier,pending,directory,expected_self):
    import json
    directory=pathlib.Path(directory);source=directory/'production-upgrade-delivery.py'
    fd=os.open(source,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_nlink!=1 or info.st_mode&0o022 or info.st_size>4*1024*1024: raise ValueError('unsafe local delivery')
        with os.fdopen(os.dup(fd),'rb') as stream:data=stream.read(4*1024*1024+1)
        if len(data)!=info.st_size: raise ValueError('local delivery changed')
        checked(data,UPGRADE_DELIVERY_SHA)
    finally: os.close(fd)
    upgrade=types.ModuleType('verified_upgrade_delivery');upgrade.__file__=str(source)
    exec(compile(data,str(source),'exec'),upgrade.__dict__)
    delivery,_=upgrade.local_module('production-host-delivery.py',upgrade.DELIVERY_SHA)
    own=delivery.read_file(directory/'production-pending-clear-delivery.py',os.getuid());checked(own,expected_self)
    clear=delivery.read_file(directory/'production-upgrade-pending-clear.py',os.getuid());checked(clear,CLEAR_SHA)
    initializer=delivery.read_file(directory/'production-baseline-initialize.cjs',os.getuid());checked(initializer,INITIALIZER_SHA)
    payload=json.dumps({'id':identifier,'pending':list(pending),'clear':base64.b64encode(clear).decode(),'initializer':base64.b64encode(initializer).decode()},separators=(',',':')).encode()
    parse_request(payload)
    return upgrade,delivery,own,payload


if __name__=='__main__':
    raise SystemExit('Pending reconciliation delivery remains held pending isolated verification')

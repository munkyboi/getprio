#!/usr/bin/env python3
"""Guarded start for the dedicated sandbox PostgreSQL service."""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import selectors
import select
import stat
import subprocess
import sys
import time

UNIT = 'getprio-sandbox-db.service'
FRAGMENT = '/etc/systemd/system/' + UNIT
COMMAND = '/usr/lib/postgresql/16/bin/postgres -D /var/lib/getprio-sandbox/postgres -h 127.0.0.1 -p 55432 -k /run/getprio-sandbox-db -c unix_socket_permissions=0700'
EMPTY_PROPERTIES = ('DropInPaths', 'Wants', 'Requisite', 'BindsTo', 'OnFailure', 'OnSuccess',
                    'ExecStartPre', 'ExecStartPost', 'ExecStop', 'ExecStopPost', 'EnvironmentFiles', 'Environment')
OPTIONAL_EMPTY = {'ExecStartPre', 'ExecStartPost', 'ExecStop', 'ExecStopPost', 'EnvironmentFiles'}
DEPENDENCIES = {'system.slice', 'sysinit.target', '-.mount', 'tmp.mount'}
ROOT = pathlib.Path('/var/www/getprio-sandbox')
CONTROL = pathlib.Path('/root/getprio-runtime-lock')
SETUP = ROOT/'scripts/getprio-sandbox-db-setup.py'
SETUP_SHA = '852dcc89e70e5d1bea55d57e4f6d574d10314c05d628eb42b055ce7c01bbb904'
SYSTEMCTL='/usr/bin/systemctl'
NSENTER='/usr/bin/nsenter'
NETWORK_MISMATCH='sandbox network mismatch'
PROCESS_MISMATCH='sandbox process mismatch'
DATABASE_MISMATCH='sandbox database mismatch'
BINARIES = (SYSTEMCTL,NSENTER,'/usr/bin/ip','/usr/lib/postgresql/16/bin/pg_isready')


def parse_properties(text, requested):
    if not isinstance(text, str) or len(text) > 65536:
        raise ValueError('Invalid systemd properties')
    values = {}
    for line in text.splitlines():
        key, separator, value = line.partition('=')
        if not separator or key not in requested or key in values:
            raise ValueError('Invalid systemd properties')
        values[key] = value
    if set(requested) - set(values) - OPTIONAL_EMPTY:
        raise ValueError('Incomplete systemd properties')
    return values


def verify_loaded_unit(properties):
    """Reject unexpected effective systemd configuration before any start."""
    expected = {'Id': UNIT, 'Names': UNIT, 'FragmentPath': FRAGMENT, 'LoadState': 'loaded',
                'ActiveState': 'inactive', 'SubState': 'dead', 'MainPID': '0',
                'User': 'getprio-sandbox-db', 'Group': 'getprio-sandbox-db',
                'Type':'simple', 'Restart':'on-failure', 'PrivateNetwork':'yes', 'PrivateTmp':'yes',
                'NoNewPrivileges':'yes', 'ProtectSystem':'strict', 'ProtectHome':'yes',
                'ProtectProc':'invisible', 'ProcSubset':'pid', 'TemporaryFileSystem':'/run:ro',
                'BindPaths':'/run/getprio-sandbox-db:/run/getprio-sandbox-db:rbind',
                'ReadWritePaths':'/var/lib/getprio-sandbox/postgres',
                'InaccessiblePaths':'-/var/www/getprio -/etc/getprio/sandbox-api.env -/etc/getprio/sandbox-control.env',
                'RuntimeDirectory':'getprio-sandbox-db', 'RuntimeDirectoryMode':'0700',
                'PartOf':'getprio-sandbox.target', 'TriggeredBy':'', 'NeedDaemonReload':'no', 'Job':''}
    if not isinstance(properties, dict) or any(properties.get(key) != value for key, value in expected.items()):
        raise ValueError('Sandbox DB unit is not ready')
    if any(properties.get(key, '' if key in OPTIONAL_EMPTY else None) != '' for key in EMPTY_PROPERTIES if key != 'Wants'):
        raise ValueError('Sandbox DB unit has unexpected settings')
    if (set(properties.get('Requires', '').split()) != {'system.slice', 'sysinit.target', '-.mount'} or
            set(properties.get('Wants', '').split()) != {'-.mount', 'tmp.mount'}):
        raise ValueError('Sandbox DB unit has unexpected dependencies')
    prefix = '{ path=/usr/lib/postgresql/16/bin/postgres ; argv[]=' + COMMAND + ' ; ignore_errors=no ; '
    suffix = r'start_time=\[[^\]\n]*\] ; stop_time=\[[^\]\n]*\] ; pid=0 ; code=\(null\) ; status=0/0 }'
    if not re.fullmatch(re.escape(prefix)+suffix, properties.get('ExecStart', '')):
        raise ValueError('Sandbox DB command mismatch')
    return True


def verify_dependencies(units):
    """Do not cause unrelated host units or mounts to be started."""
    if not isinstance(units, dict) or set(units) != DEPENDENCIES:
        raise ValueError('Sandbox DB dependencies unavailable')
    for name, state in units.items():
        if (name == 'tmp.mount' and isinstance(state, dict) and state.get('Id') == name and state.get('Job') == '' and
                state.get('LoadState') == 'not-found' and state.get('ActiveState') == 'inactive'):
            continue
        if not isinstance(state, dict) or state.get('Id') != name or state.get('LoadState') != 'loaded' or state.get('ActiveState') != 'active' or state.get('Job') != '':
            raise ValueError('Sandbox DB dependencies unavailable')
    return True


def command(arguments, timeout=15):
    process=subprocess.Popen(arguments,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                             env={'PATH':'/usr/sbin:/usr/bin:/bin','HOME':'/nonexistent','LC_ALL':'C'})
    deadline=time.monotonic()+timeout; data=bytearray()
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout,selectors.EVENT_READ)
            while True:
                remaining=deadline-time.monotonic()
                if remaining<=0: raise subprocess.TimeoutExpired(arguments,timeout)
                if not selector.select(remaining): raise subprocess.TimeoutExpired(arguments,timeout)
                chunk=os.read(process.stdout.fileno(),8192)
                if not chunk: break
                data.extend(chunk)
                if len(data)>65536: raise ValueError('system output too large')
        remaining=deadline-time.monotonic()
        if remaining<=0: raise subprocess.TimeoutExpired(arguments,timeout)
        code=process.wait(timeout=remaining)
        if code: raise subprocess.CalledProcessError(code,arguments)
        return data.decode('utf-8')
    finally:
        if process.poll() is None: process.kill();process.wait()
        process.stdout.close()


def show(name, fields, run=command):
    output=run([SYSTEMCTL,'show','--all',*['--property='+field for field in fields],'--',name])
    return parse_properties(output,set(fields))


def load_setup():
    for directory in reversed((SETUP.parent,*SETUP.parent.parents)):
        item=os.lstat(directory)
        if not stat.S_ISDIR(item.st_mode) or item.st_uid!=0 or item.st_mode&0o022: raise ValueError('unsafe setup path')
    item=os.lstat(SETUP)
    if not stat.S_ISREG(item.st_mode) or item.st_uid!=0 or item.st_mode&0o022 or item.st_nlink!=1 or item.st_size>1024*1024:
        raise ValueError('unsafe setup')
    fd=os.open(SETUP,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(fd);raw=os.read(fd,1024*1024+1)
        if ((opened.st_dev,opened.st_ino,opened.st_size)!=(item.st_dev,item.st_ino,item.st_size) or
                len(raw)!=opened.st_size or hashlib.sha256(raw).hexdigest()!=SETUP_SHA): raise ValueError('setup mismatch')
    finally: os.close(fd)
    module=importlib.util.module_from_spec(importlib.util.spec_from_loader('sandbox_db_setup',loader=None))
    exec(compile(raw,str(SETUP),'exec'),module.__dict__)
    return module


def verify_network(pid, run=command):
    prefix=[NSENTER,'-t',str(pid),'-n','/usr/bin/ip','-j']
    links=json.loads(run([*prefix,'link','show']))
    if not isinstance(links,list) or len(links)!=1 or links[0].get('ifname')!='lo' or 'UP' not in links[0].get('flags',[]):
        raise ValueError(NETWORK_MISMATCH)
    verify_network_family(prefix,'-4',{'127.0.0.0/8','127.0.0.1','127.255.255.255'},[(0,'local'),(32766,'main'),(32767,'default')],run)
    verify_network_family(prefix,'-6',{'::1'},[(0,'local'),(32766,'main')],run)


def verify_network_family(prefix,family,allowed,expected,run):
    routes=json.loads(run([*prefix,family,'route','show','table','all']))
    if not isinstance(routes,list) or any(route.get('dev')!='lo' or route.get('table')!='local' or
            route.get('protocol')!='kernel' or route.get('type') not in ('local','broadcast') or
            route.get('dst') not in allowed for route in routes): raise ValueError(NETWORK_MISMATCH)
    rules=json.loads(run([*prefix,family,'rule','show']))
    if not isinstance(rules,list) or len(rules)!=len(expected): raise ValueError(NETWORK_MISMATCH)
    for rule,(priority,table) in zip(rules,expected):
        if set(rule)!={'priority','src','table'} or (rule['priority'],rule['src'],rule['table'])!=(priority,'all',table):
            raise ValueError(NETWORK_MISMATCH)


def process_start(pid):
    raw=(pathlib.Path('/proc')/str(pid)/'stat').read_text(encoding='ascii')
    end=raw.rfind(')')
    if end<0: raise ValueError(PROCESS_MISMATCH)
    fields=raw[end+2:].split()
    if len(fields)<20 or not re.fullmatch(r'[1-9]\d*',fields[19],re.ASCII): raise ValueError(PROCESS_MISMATCH)
    return fields[19]


def verify_pid(pid,pidfd,started):
    poller=select.poll();poller.register(pidfd,select.POLLIN|select.POLLHUP|select.POLLERR)
    if poller.poll(0) or process_start(pid)!=started: raise ValueError('sandbox process changed')


def verify_process_identity(pid,account):
    proc=pathlib.Path('/proc')/str(pid)
    if os.readlink(proc/'ns/net')==os.readlink('/proc/1/ns/net'): raise ValueError(NETWORK_MISMATCH)
    if os.readlink(proc/'ns/mnt')==os.readlink('/proc/1/ns/mnt'): raise ValueError('sandbox mount namespace mismatch')
    if (proc/'cgroup').read_text(encoding='ascii').strip()!='0::/system.slice/'+UNIT:
        raise ValueError('sandbox service cgroup mismatch')
    for hidden in ('run/postgresql/.s.PGSQL.5432','root/.pm2/rpc.sock','root/.pm2/pub.sock'):
        if os.path.lexists(proc/'root'/hidden): raise ValueError('production socket visible')
    if os.path.realpath(proc/'exe')!='/usr/lib/postgresql/16/bin/postgres': raise ValueError(PROCESS_MISMATCH)
    status={}
    for line in (proc/'status').read_text(encoding='ascii').splitlines():
        key,separator,value=line.partition(':')
        if separator and key in ('Uid','Gid','Groups'):
            if key in status: raise ValueError(PROCESS_MISMATCH)
            status[key]=value.split()
    for label,expected in [('Uid',account['users']['getprio-sandbox-db']),('Gid',account['groups']['getprio-sandbox-db'])]:
        values=status.get(label,[])
        if len(values)!=4 or any(not value.isascii() or not value.isdigit() or int(value)!=expected for value in values):
            raise ValueError(PROCESS_MISMATCH)
    groups=status.get('Groups')
    if groups is None or any(not value.isascii() or not value.isdigit() or int(value)!=account['groups']['getprio-sandbox-db'] for value in groups):
        raise ValueError('sandbox process groups mismatch')


def verify_database(pid,account,cluster,setup,run):
    data=os.lstat(setup.DATA)
    if (data.st_dev,data.st_ino)!=(cluster['dataDev'],cluster['dataIno']): raise ValueError('sandbox data mismatch')
    marker=setup.DATA/'postmaster.pid'; before=os.lstat(marker)
    if (not stat.S_ISREG(before.st_mode) or before.st_uid!=account['users']['getprio-sandbox-db'] or
            before.st_nlink!=1 or before.st_size>4096): raise ValueError(DATABASE_MISMATCH)
    handle=os.open(marker,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        opened=os.fstat(handle);raw=os.read(handle,4097);after=os.fstat(handle)
        marker_identity=lambda item:(item.st_dev,item.st_ino,item.st_size,item.st_mtime_ns,item.st_ctime_ns)
        if marker_identity(before)!=marker_identity(opened) or marker_identity(opened)!=marker_identity(after) or len(raw)!=opened.st_size:
            raise ValueError(DATABASE_MISMATCH)
    finally: os.close(handle)
    postmaster=raw.decode('ascii').splitlines()
    if len(postmaster)<4 or postmaster[0]!=str(pid) or postmaster[1]!=str(setup.DATA) or postmaster[3]!='55432':
        raise ValueError(DATABASE_MISMATCH)
    output=run([str(setup.CONTROLDATA),str(setup.DATA)])
    match=re.search(r'^Database system identifier:\s*([1-9]\d*)\s*$',output,re.MULTILINE|re.ASCII)
    if not match or hashlib.sha256(match.group(1).encode('ascii')).hexdigest()!=cluster['clusterFingerprint']:
        raise ValueError('sandbox cluster mismatch')


def verify_listeners(pid):
    proc=pathlib.Path('/proc')/str(pid)
    sockets=set()
    for entry in (proc/'fd').iterdir():
        try: target=os.readlink(entry)
        except FileNotFoundError: continue
        match=re.fullmatch(r'socket:\[(\d+)\]',target,flags=re.ASCII)
        if match: sockets.add(match.group(1))
    listeners=[]
    for line in (proc/'net/tcp').read_text(encoding='ascii').splitlines()[1:]:
        fields=line.split()
        if len(fields)>9 and fields[3]=='0A':
            listeners.append((fields[1],fields[9]))
    if len(listeners)!=1 or listeners[0][0]!='0100007F:'+format(55432,'04X') or listeners[0][1] not in sockets:
        raise ValueError('sandbox listener mismatch')
    for line in (proc/'net/tcp6').read_text(encoding='ascii').splitlines()[1:]:
        fields=line.split()
        if len(fields)>9 and fields[3]=='0A':
            raise ValueError('unexpected IPv6 listener')


def verify_process(pid,account,cluster,setup,run=command):
    verify_process_identity(pid,account)
    verify_database(pid,account,cluster,setup,run)
    verify_listeners(pid)
    verify_network(pid,run)


def run_locked(fd,setup,bootstrap,helper,run=command):
    identity=helper.verify_lock(fd); account,cluster,manifest=setup.validate_receipts(bootstrap,helper,identity)
    helper.ancestors(pathlib.Path(FRAGMENT).parent)
    if helper.file_sha256(pathlib.Path(FRAGMENT),65536)!=setup.UNIT_SHA: raise ValueError('unit mismatch')
    fields={'Id','Names','FragmentPath','LoadState','ActiveState','SubState','MainPID','User','Group','Type','Restart',
            'PrivateNetwork','PrivateTmp','NoNewPrivileges','ProtectSystem','ProtectHome','ProtectProc','ProcSubset',
            'TemporaryFileSystem','BindPaths','ReadWritePaths','InaccessiblePaths','RuntimeDirectory','RuntimeDirectoryMode',
            'PartOf','TriggeredBy','NeedDaemonReload','Job','Requires','Wants','ExecStart',*EMPTY_PROPERTIES}
    verify_loaded_unit(show(UNIT,fields,run))
    deps={name:show(name,{'Id','LoadState','ActiveState','Job'},run) for name in DEPENDENCIES}
    verify_dependencies(deps)
    if helper.verify_lock(fd)!=identity or setup.validate_receipts(bootstrap,helper,identity)!=(account,cluster,manifest):
        raise ValueError('bootstrap changed')
    if helper.file_sha256(pathlib.Path(FRAGMENT),65536)!=setup.UNIT_SHA: raise ValueError('unit changed')
    verify_loaded_unit(show(UNIT,fields,run))
    verify_dependencies({name:show(name,{'Id','LoadState','ActiveState','Job'},run) for name in DEPENDENCIES})
    run([SYSTEMCTL,'start','--job-mode=fail',UNIT],timeout=30)
    verify_started(fd,identity,account,cluster,setup,helper,run)


def verify_started(fd,identity,account,cluster,setup,helper,run):
    status_fields={'Id','LoadState','ActiveState','SubState','MainPID','InvocationID','Job'}
    for _ in range(50):
        state=show(UNIT,status_fields,run)
        if state.get('ActiveState')=='active' and state.get('SubState')=='running' and re.fullmatch(r'[1-9]\d*',state.get('MainPID',''),re.ASCII): break
        time.sleep(0.1)
    else: raise ValueError('sandbox service not ready')
    if (state.get('Id')!=UNIT or state.get('LoadState')!='loaded' or state.get('Job')!='' or
            not re.fullmatch(r'[a-f0-9]{32}',state.get('InvocationID',''))): raise ValueError('sandbox service mismatch')
    pid=int(state['MainPID']);pidfd=os.pidfd_open(pid,0)
    try:
        started=process_start(pid);verify_pid(pid,pidfd,started)
        for _ in range(50):
            verify_pid(pid,pidfd,started)
            try:
                run([NSENTER,'-t',str(pid),'-n','/usr/lib/postgresql/16/bin/pg_isready','-h','127.0.0.1','-p','55432','-t','1'])
                break
            except subprocess.CalledProcessError: time.sleep(0.1)
        else: raise ValueError('sandbox database not ready')
        verify_pid(pid,pidfd,started);verify_process(pid,account,cluster,setup,run);verify_pid(pid,pidfd,started)
        if helper.verify_lock(fd)!=identity or show(UNIT,status_fields,run)!=state: raise ValueError('sandbox service changed')
        verify_pid(pid,pidfd,started)
    finally: os.close(pidfd)


def main():
    if os.geteuid()!=0 or not sys.flags.isolated or sys.argv[1:]!=['--writers-independently-frozen']:
        raise ValueError('isolated root and independent writer freeze required')
    if pathlib.Path(os.path.realpath(__file__))!=ROOT/'scripts/getprio-sandbox-db-start.py': raise ValueError('invalid entrypoint')
    setup=load_setup();bootstrap=setup.load_bootstrap();helper=bootstrap.load_operator('getprio-sandbox-provision-operator.py',bootstrap.HELPER_HASH)
    for path in (ROOT,CONTROL,setup.PRIVATE,setup.DATA.parent): helper.ancestors(path)
    for binary in BINARIES:
        path=pathlib.Path(binary);helper.ancestors(path.parent);helper.protected(path,False)
    helper.protected(CONTROL,True,private=True);helper.protected(setup.PRIVATE,True,private=True)
    if hashlib.sha256(helper.read_protected(pathlib.Path('/etc/machine-id'),4096)).hexdigest()!=helper.MACHINE_SHA256: raise ValueError('host mismatch')
    fd=os.open(CONTROL/'writer.lock',os.O_RDWR|os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if helper.read_protected(CONTROL/'installation.complete',128,private=True)!=b'getprio-runtime-lock-v1\n' or os.path.lexists(CONTROL/'installation.pending'):
            raise ValueError('lock unavailable')
        run_locked(fd,setup,bootstrap,helper)
    finally: os.close(fd)


if __name__=='__main__':
    try: main()
    except Exception:
        print('Sandbox DB start refused or uncertain; preserve pending state and inspect its service.',file=sys.stderr)
        sys.exit(1)

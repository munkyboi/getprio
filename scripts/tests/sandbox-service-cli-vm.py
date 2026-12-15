"""Disposable guest private namespaces only; synthetic fixed paths and identities."""
import hashlib
import json
import os
import pathlib
import shutil
import subprocess

source=pathlib.Path(os.environ['SYNTHETIC_SOURCE']).resolve()
root=pathlib.Path('/var/www/getprio-sandbox'); (root/'scripts').mkdir(parents=True); (root/'deploy').mkdir()
shutil.copytree(source/'deploy/systemd',root/'deploy/systemd')
control=pathlib.Path('/root/getprio-runtime-lock'); control.mkdir(mode=0o700)
private=pathlib.Path('/root/getprio-sandbox-provision'); private.mkdir(mode=0o700)
etc=pathlib.Path('/etc'); (etc/'getprio').mkdir(); (etc/'systemd/system').mkdir(parents=True)
shutil.copyfile(root/'deploy/systemd/getprio-sandbox-db.service',etc/'systemd/system/getprio-sandbox-db.service')
(etc/'machine-id').write_text('synthetic-machine-id\n')
(etc/'nsswitch.conf').write_text('passwd: files\ngroup: files\n')
(etc/'passwd').write_text('root:x:0:0:root:/root:/bin/sh\ngetprio-sandbox-db:x:21001:22001::/nonexistent:/usr/sbin/nologin\ngetprio-sandbox-control:x:21002:22002::/nonexistent:/usr/sbin/nologin\ngetprio-sandbox:x:21003:22002::/nonexistent:/usr/sbin/nologin\ngetprio-sandbox-ingress:x:21004:22003::/nonexistent:/usr/sbin/nologin\n')
(etc/'group').write_text('root:x:0:\ngetprio-sandbox-db:x:22001:\ngetprio-sandbox-control:x:22002:\ngetprio-sandbox-web:x:22003:\n')
accounts={'users':{'getprio-sandbox-db':21001,'getprio-sandbox-control':21002,'getprio-sandbox':21003,'getprio-sandbox-ingress':21004},
          'groups':{'getprio-sandbox-db':22001,'getprio-sandbox-control':22002,'getprio-sandbox-web':22003}}
api={key:key+'x'*40 for key in ('JWT_SECRET','CSRF_SECRET','MFA_ENCRYPTION_SECRET','MFA_RECOVERY_PEPPER','DEVELOPER_API_KEY_PEPPER')}
api.update({'DATABASE_URL':'postgres://getprio_sandbox_login:synthetic@127.0.0.1:55432/getprio_sandbox','SANDBOX_CONTROL_TOKEN':'t'*43})
config={'release':'a'*40,'sourceDigest':'b'*64,'api':api,'control':{'SANDBOX_CONTROL_DATABASE_URL':'postgres://control:synthetic@127.0.0.1:5432/production',
        'SANDBOX_CONTROL_TOKEN':'t'*43,'DEVELOPER_API_KEY_PEPPER':'p'*40}}
credentials={'release':'a'*40,'sourceDigest':'b'*64}
for path,data in ((control/'writer.lock',b''),(control/'operation.pending',b'synthetic pending'),
                  (control/'installation.complete',b'getprio-runtime-lock-v1\n'),(private/'service-environment.json',json.dumps(config).encode()),
                  (private/'credentials',json.dumps(credentials).encode())):
    path.write_bytes(data);path.chmod(0o600)
helper='''import hashlib,os,pathlib,stat\nfrom types import SimpleNamespace\nCONTROL=pathlib.Path('/root/getprio-runtime-lock'); CREDENTIALS=pathlib.Path('/root/getprio-sandbox-provision/credentials'); RECOVERY_HELPER=None; RECOVERY_HELPER_SHA256=None\nMACHINE_SHA256=hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()\ndef ancestors(p):\n i=os.lstat(p)\n if not stat.S_ISDIR(i.st_mode) or i.st_uid!=0 or i.st_mode&0o022: raise ValueError()\ndef protected(p,d,private=False):\n i=os.lstat(p)\n if i.st_uid!=0 or i.st_mode&0o022: raise ValueError()\n return i\ndef read_private(p,n): return pathlib.Path(p).read_bytes()\ndef closure_digest(): return 'b'*64\ndef pinned_file_digest(p): return hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest()\ndef verify(fd):\n a=os.fstat(fd);b=(CONTROL/'operation.pending').stat();return (a.st_dev,a.st_ino,b.st_dev,b.st_ino)\ndef load_bridge_helper():return SimpleNamespace(verify_lock=verify)\ndef load_pinned_helper(*a):return None\ndef linked_receipts(*a):return ({},b'provision',ACCOUNTS,b'runtime',22002)\n'''
helper+='ACCOUNTS='+repr(json.dumps(accounts).encode())+'\n'
helper_path=root/'scripts/getprio-sandbox-baseline-operator.py'; helper_path.write_text(helper);helper_path.chmod(0o600)
original=(source/'scripts/getprio-sandbox-service-setup.py').read_text()
old=hashlib.sha256((source/'scripts/getprio-sandbox-baseline-operator.py').read_bytes()).hexdigest()
if original.count(old)!=1: raise AssertionError('unexpected helper pin')
entry=root/'scripts/getprio-sandbox-service-setup.py';entry.write_text(original.replace(old,hashlib.sha256(helper.encode()).hexdigest()));entry.chmod(0o600)
result=subprocess.run(['/usr/bin/python3','-I',str(entry),'--writers-independently-frozen'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
if result.returncode or not (control/'operation.pending').exists(): raise AssertionError('synthetic setup refused')
if len(list((etc/'systemd/system').iterdir()))!=5 or len(list((etc/'getprio').iterdir()))!=3: raise AssertionError('missing files')
if any((etc/'getprio'/name).stat().st_mode&0o777!=0o600 for name in ('sandbox-api.env','sandbox-control.env')): raise AssertionError('unsafe env permissions')
if (etc/'getprio/sandbox-key-authority').stat().st_mode&0o777!=0o750: raise AssertionError('unsafe key directory')
again=subprocess.run(['/usr/bin/python3','-I',str(entry),'--writers-independently-frozen'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
if again.returncode==0: raise AssertionError('existing files were accepted')
print('PASS: direct isolated service setup CLI writes new-only synthetic files and retains pending.')

"""Disposable guest private namespaces only; synthetic modules and identities."""
import hashlib
import json
import os
import pathlib
import subprocess

source=pathlib.Path(os.environ['SYNTHETIC_SOURCE'])
root=pathlib.Path('/var/www/getprio-sandbox'); scripts=root/'scripts'; scripts.mkdir(parents=True)
control=pathlib.Path('/root/getprio-runtime-lock'); control.mkdir(mode=0o700)
private=pathlib.Path('/root/private'); private.mkdir(mode=0o700)
output=pathlib.Path('/root/output'); output.mkdir(mode=0o700)
for path,data in ((control/'writer.lock',b''),(control/'installation.complete',b'getprio-runtime-lock-v1\n'),
                  (control/'operation.pending',b'initial synthetic marker'),
                  (private/'credentials',json.dumps({'release':'a'*40,'sourceDigest':'b'*64}).encode()),
                  (private/'config',json.dumps({'release':'a'*40,'sourceDigest':'b'*64,'accountUrl':'synthetic','roleFingerprint':'c'*64}).encode()),
                  (private/'key-config',json.dumps({'release':'a'*40,'sourceDigest':'b'*64,'accountUrl':'synthetic','roleFingerprint':'d'*64}).encode()),
                  (output/'role',b'role')):
    path.write_bytes(data); path.chmod(0o600)
baseline='''import hashlib,os,pathlib,stat\nfrom types import SimpleNamespace\nCONTROL=pathlib.Path('/root/getprio-runtime-lock'); CREDENTIALS=pathlib.Path('/root/private/credentials'); DESTINATION=pathlib.Path('/root/output/base')\nMACHINE_SHA256=hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest(); RECOVERY_HELPER=None; RECOVERY_HELPER_SHA256=None\ndef ancestors(p):\n    i=os.lstat(p)\n    if not stat.S_ISDIR(i.st_mode) or i.st_uid!=0 or i.st_mode&0o022: raise ValueError()\ndef protected(p,d,private=False):\n    i=os.lstat(p)\n    if i.st_uid!=0 or i.st_mode&0o022: raise ValueError()\n    return i\ndef read_private(p,n): return pathlib.Path(p).read_bytes()\ndef closure_digest(): return 'b'*64\ndef verify(fd):\n    a=os.fstat(fd); b=(CONTROL/'operation.pending').stat(); return (a.st_dev,a.st_ino,b.st_dev,b.st_ino)\ndef load_bridge_helper(): return SimpleNamespace(verify_lock=verify)\ndef load_pinned_helper(*a): return None\ndef linked_receipts(*a): return ({'release':'a'*40,'sourceDigest':'d'*64},b'provision',b'accounts',b'runtime',1)\ndef validate_result(raw,*a):\n    if raw!=b'{"productionClusterId":"1"}': raise ValueError()\n'''
account='''import pathlib\nCONFIG=pathlib.Path('/root/private/config'); DESTINATION=pathlib.Path('/root/output/role')\ndef read_baseline(helper): return b'{"productionClusterId":"1"}'\ndef validate_account(raw,*a):\n    if raw!=b'role': raise ValueError()\n'''
pair='''def publish_pair(fd,helper,account,verify,renewal):\n    verify(fd)\n    open('/root/output/pair-ran','wb').write(b'yes')\n'''
key='''import pathlib\nCONFIG=pathlib.Path('/root/private/key-config'); DESTINATION=pathlib.Path('/root/output/key-role')\ndef main(fd,renewal):\n    renewal[1]()\n    open('/root/output/key-ran','wb').write(b'yes')\n'''
checkpoint='''import pathlib\nRENEWAL_PREFIX=b'sandbox-renewal-v1:'\ndef complete(fd,path,verify,accept,evidence,operation_id=None):\n    verify(fd)\n    if not accept(evidence): raise ValueError()\n    (path/'operation.pending').unlink()\n'''
modules={'baseline':baseline,'account':account,'key':key,'pair':pair,'checkpoint':checkpoint,'guard':'# unused synthetic guard\n'}
caller=(source/'scripts/getprio-sandbox-renewal-caller.py').read_text()
real={'baseline':'getprio-sandbox-baseline-operator.py','account':'getprio-sandbox-account-baseline-operator.py','key':'getprio-sandbox-key-baseline-operator.py',
      'pair':'sandbox-baseline-pair.py','checkpoint':'sandbox-completion-checkpoint.py','guard':'sandbox-rebind-guard.py'}
for key,text in modules.items():
    path=scripts/real[key]; path.write_text(text); path.chmod(0o600)
    old=hashlib.sha256((source/'scripts'/real[key]).read_bytes()).hexdigest()
    if caller.count(old)!=1: raise AssertionError('unexpected synthetic pin')
    caller=caller.replace(old,hashlib.sha256(text.encode()).hexdigest())
entry=scripts/'getprio-sandbox-renewal-caller.py'; entry.write_text(caller); entry.chmod(0o600)
result=subprocess.run(['/usr/bin/python3','-I',str(entry),'--writers-independently-frozen','--existing-pending'],
                      stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
if result.returncode==0 or not (output/'pair-ran').exists() or not (output/'key-ran').exists() or not (control/'operation.pending').exists():
    raise AssertionError('synthetic fixed-path CLI failed to hold pending')
print('PASS: direct fixed-path CLI holds pending without a recovery audit.')

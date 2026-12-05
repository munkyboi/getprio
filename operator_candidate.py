#!/usr/bin/env python3
"""Experimental operator candidate; NOT APPROVED FOR PRODUCTION."""
import fcntl, hashlib, importlib.util, json, os, shutil, stat, subprocess, sys
from pathlib import Path
BASE=Path('/tmp/getprio-checkout-reconcile-20261205').resolve()
s=importlib.util.spec_from_file_location('preflight',Path(__file__).resolve().parent/'operator_preflight.py'); pre=importlib.util.module_from_spec(s); s.loader.exec_module(pre)
def git(r,*a): return subprocess.check_output(['git','-C',str(r),*a])
def sync_dir(p):
 fd=os.open(p,os.O_RDONLY|getattr(os,'O_DIRECTORY',0))
 try: os.fsync(fd)
 finally: os.close(fd)
def sync_file(p):
 fd=os.open(p,os.O_RDONLY|getattr(os,'O_NOFOLLOW',0))
 try:
  if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('nonregular sync target')
  os.fsync(fd)
 finally: os.close(fd)
def sync_tree_parents(p,root):
 p=Path(p); root=Path(root)
 if not (p==root or p.is_relative_to(root)): raise ValueError('sync path outside root')
 while True:
  sync_dir(p)
  if p==root: break
  p=p.parent
def atomic(p,data,mode=0o600):
 tmp=p.with_name(p.name+'.tmp')
 if os.path.lexists(tmp):
  if not tmp.is_file() or tmp.is_symlink() or tmp.read_bytes()!=data: raise ValueError('unverified temp '+str(tmp))
  tmp.unlink()
 fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,mode)
 os.fchmod(fd,mode)
 with os.fdopen(fd,'wb') as f: f.write(data); f.flush(); os.fsync(f.fileno())
 os.replace(tmp,p); d=os.open(p.parent,os.O_RDONLY); os.fsync(d); os.close(d)
def blob(r,commit,path):
 row=git(r,'ls-tree','-z',commit,'--',path)
 if not row: return None
 meta,name=row.rstrip(b'\0').split(b'\t',1); mode,typ,oid=meta.split()
 if typ!=b'blob' or mode not in (b'100644',b'100755'): raise ValueError('unsupported object')
 return {'sha':hashlib.sha256(git(r,'cat-file','blob',oid.decode())).hexdigest(),'mode':int(mode[-3:],8)}
def current(p):
 try: st=p.lstat()
 except FileNotFoundError: return None
 if not stat.S_ISREG(st.st_mode): raise ValueError('nonregular path '+str(p))
 return {'sha':hashlib.sha256(p.read_bytes()).hexdigest(),'mode':stat.S_IMODE(st.st_mode)}
def overlay(r,commit=pre.OVERLAY):
 entries=git(r,'ls-tree','-r','-z',commit,'--','backend/src').split(b'\0')[:-1]
 expected={os.fsdecode(e.split(b'\t',1)[1]) for e in entries}
 root=r/'backend/src'; actual={str(p.relative_to(r)) for p in root.rglob('*') if p.is_file() or p.is_symlink()}
 if expected!=actual: raise ValueError('backend overlay inventory mismatch')
 for p in expected:
  if current(r/p)!=blob(r,commit,p): raise ValueError('backend overlay mismatch')
def run(r,cmd,stop=''):
 r=Path(r).resolve(strict=True)
 prod=(r==Path('/var/www/getprio') and os.environ.get('CHECKOUT_OPERATOR_MODE')=='production')
 if not prod and (not r.is_relative_to(BASE) or r==BASE): raise ValueError('invalid operator root')
 if prod:
  if os.geteuid()!=0 or os.environ.get('CHECKOUT_WRITERS_FROZEN')!='1': raise ValueError('root and writer freeze attestation required')
  mid=Path('/etc/machine-id'); st=mid.lstat()
  if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_nlink!=1: raise ValueError('invalid machine identity file')
  if hashlib.sha256(mid.read_bytes()).hexdigest()!='a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94': raise ValueError('wrong host')
  for p in (Path('/var'),Path('/var/www'),Path('/var/www/getprio'),Path('/var/www/getprio/.git'),Path('/root')):
   st=p.lstat()
   if not stat.S_ISDIR(st.st_mode) or st.st_uid!=0 or st.st_mode & 0o022: raise ValueError('unsafe directory '+str(p))
 gd=Path(git(r,'rev-parse','--absolute-git-dir').decode().strip()).resolve()
 if prod and gd!=Path('/var/www/getprio/.git'): raise ValueError('unexpected git directory')
 if not prod and not gd.is_relative_to(BASE): raise ValueError('fixture git dir only')
 state=Path('/root/.getprio-reconcile-c62') if prod else r.parent/(r.name+'.transaction')
 lock=Path('/root/.getprio-reconcile-c62.lock') if prod else r.parent/(r.name+'.lock')
 anchor=Path('/root/.getprio-reconcile-c62.anchor') if prod else r.parent/(r.name+'.anchor')
 flags=os.O_RDWR|os.O_CREAT|getattr(os,'O_NOFOLLOW',0)
 fd=os.open(lock,flags,0o600)
 with os.fdopen(fd,'r+b') as lf:
  st=os.fstat(lf.fileno())
  if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.geteuid() or st.st_nlink!=1 or st.st_mode & 0o077: raise ValueError('unsafe lock')
  fcntl.flock(lf,fcntl.LOCK_EX)
  if cmd=='prepare':
   if state.exists(): raise ValueError('transaction exists')
   pre.check(r); overlay(r)
   for n in ('HEAD','index'):
    st=(gd/n).lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.geteuid() or st.st_nlink!=1: raise ValueError('unsafe Git metadata '+n)
   paths=[os.fsdecode(x) for x in git(r,'diff','--name-only','-z',pre.OLD,pre.NEW,'--','.',' :(exclude)backend/src'.strip()).split(b'\0')[:-1]]
   paths+=[os.fsdecode(x) for x in git(r,'diff','--name-only','-z',pre.OVERLAY,pre.NEW,'--',pre.EXTRA).split(b'\0')[:-1]]
   if anchor.exists(): raise ValueError('anchor exists')
   state.mkdir(mode=0o700); sync_dir(state.parent)
   (state/'files').mkdir(mode=0o700); sync_dir(state)
   if stop=='backup': os._exit(90)
   manifest={'paths':paths,'old':{},'new':{},'git_modes':{n:stat.S_IMODE((gd/('HEAD' if n=='head' else n)).stat().st_mode) for n in ('head','index')}}
   for i,p in enumerate(paths):
    manifest['old'][p]=current(r/p); manifest['new'][p]=blob(r,pre.NEW,p)
    if manifest['old'][p] is not None: atomic(state/'files'/str(i),(r/p).read_bytes())
   atomic(state/'head',(gd/'HEAD').read_bytes()); atomic(state/'index',(gd/'index').read_bytes())
   atomic(state/'manifest',json.dumps(manifest,sort_keys=True).encode())
   digests={n:hashlib.sha256((state/n).read_bytes()).hexdigest() for n in ('head','index','manifest')}
   atomic(anchor,json.dumps(digests,sort_keys=True).encode()); atomic(state/'phase',b'prepared')
   if stop=='prepared': os._exit(91)
   print('prepared anchor sha256:',hashlib.sha256(anchor.read_bytes()).hexdigest()); return
  if cmd=='apply':
   if not anchor.exists() or not state.is_dir(): raise ValueError('missing preparation')
   expected_digest=os.environ.get('FIXTURE_ANCHOR_SHA256','')
   if len(expected_digest)!=64 or hashlib.sha256(anchor.read_bytes()).hexdigest()!=expected_digest: raise ValueError('independent anchor missing or mismatch')
   expected=json.loads(anchor.read_text())
   for n in ('head','index','manifest'):
    if hashlib.sha256((state/n).read_bytes()).hexdigest()!=expected.get(n): raise ValueError('anchor mismatch '+n)
   if (state/'phase').read_bytes()!=b'prepared': raise ValueError('unexpected phase')
   pre.check(r); overlay(r)
   manifest=json.loads((state/'manifest').read_text()); paths=manifest['paths']
   for i,p in enumerate(paths):
    if current(r/p)!=manifest['old'][p]: raise ValueError('before-image drift '+p)
    if manifest['old'][p] is not None and hashlib.sha256((state/'files'/str(i)).read_bytes()).hexdigest()!=manifest['old'][p]['sha']: raise ValueError('backup corruption '+p)
   # Seal a verified prepared backup, including one produced by an older
   # preparer, before touching checkout state.
   for n in ('head','index','manifest','phase'): sync_file(state/n)
   for i,p in enumerate(paths):
    if manifest['old'][p] is not None: sync_file(state/'files'/str(i))
   sync_file(anchor); sync_dir(state/'files'); sync_dir(state); sync_dir(state.parent); sync_dir(anchor.parent)
   subprocess.check_call(['git','-C',str(r),'reset','--mixed',pre.NEW],stdout=subprocess.DEVNULL)
   sync_file(gd/'HEAD'); sync_file(gd/'index'); sync_dir(gd)
   atomic(state/'phase',b'reset')
   if stop=='reset': os._exit(92)
   for i,p in enumerate(paths):
    if current(r/p)!=manifest['old'][p]: raise ValueError('path drift before restore '+p)
    subprocess.check_call(['git','-C',str(r),'restore','--worktree','--',p],preexec_fn=lambda: os.umask(0o022))
    if os.path.lexists(r/p): sync_file(r/p)
    sync_tree_parents((r/p).parent,r)
    if stop=='path' and i==0: os._exit(93)
   overlay(r,pre.NEW); atomic(state/'phase',b'complete')
   return
  if cmd!='recover' or not state.is_dir(): raise ValueError('no recovery state')
  if not anchor.exists():
   pre.check(r); overlay(r)
   raise ValueError('incomplete preparation; checkout verified unchanged; preserve backup')
  expected_digest=os.environ.get('FIXTURE_ANCHOR_SHA256','')
  if len(expected_digest)!=64 or hashlib.sha256(anchor.read_bytes()).hexdigest()!=expected_digest: raise ValueError('independent anchor missing or mismatch')
  expected=json.loads(anchor.read_text())
  for n in ('head','index','manifest'):
   if hashlib.sha256((state/n).read_bytes()).hexdigest()!=expected.get(n): raise ValueError('anchor mismatch '+n)
  man=json.loads((state/'manifest').read_text())
  if len(man['paths'])!=19: raise ValueError('bad inventory')
  # Verify every path and backup before writing any recovery data.
  for i,p in enumerate(man['paths']):
   if current(r/p) not in (man['old'][p],man['new'][p]): raise ValueError('foreign drift '+p)
   if man['old'][p] is not None and hashlib.sha256((state/'files'/str(i)).read_bytes()).hexdigest()!=man['old'][p]['sha']: raise ValueError('backup corruption '+p)
  for i,p in enumerate(man['paths']):
   dest=r/p; old=man['old'][p]
   if old is None:
    if os.path.lexists(dest): dest.unlink(); sync_tree_parents(dest.parent,r)
   else:
    data=(state/'files'/str(i)).read_bytes()
    if hashlib.sha256(data).hexdigest()!=old['sha']: raise ValueError('backup corruption')
    dest.parent.mkdir(parents=True,exist_ok=True); tmp=dest.with_name(dest.name+'.fixture-recover')
    if os.path.lexists(tmp):
     if not tmp.is_file() or tmp.is_symlink() or tmp.read_bytes()!=data: raise ValueError('unverified recovery temp')
     tmp.unlink()
    atomic(tmp,data,old['mode']); os.replace(tmp,dest); sync_tree_parents(dest.parent,r)
   if stop=='recoverpath' and i==0: os._exit(94)
  atomic(gd/'index',(state/'index').read_bytes(),man['git_modes']['index'])
  if stop=='recoverindex': os._exit(95)
  atomic(gd/'HEAD',(state/'head').read_bytes(),man['git_modes']['head']); overlay(r)
  if git(r,'rev-parse','HEAD').decode().strip()!=pre.OLD: raise ValueError('HEAD recovery mismatch')
  git(r,'status','--porcelain=v1','--untracked-files=no')
  git(r,'write-tree')
  # Git may refresh/rewrite the index with the caller's umask during checks.
  # Restore the independently anchored exact before-image after the last Git call.
  saved_index=(state/'index').read_bytes()
  atomic(gd/'index',saved_index,man['git_modes']['index'])
  st=(gd/'index').lstat()
  if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode)!=man['git_modes']['index'] or hashlib.sha256((gd/'index').read_bytes()).hexdigest()!=expected['index']: raise ValueError('index final verification failed')
  atomic(state/'phase',b'recovered')
if __name__=='__main__':
 try: run(*sys.argv[1:]); print('PASS')
 except Exception as e: print('HOLD:',e); sys.exit(1)

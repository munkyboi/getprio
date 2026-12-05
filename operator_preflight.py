#!/usr/bin/env python3
"""Synthetic preflight only. No write or production authorization."""
import os, stat, subprocess, sys, tempfile
from pathlib import Path
ROOT = Path('/tmp/getprio-checkout-reconcile-20261205').resolve()
OLD='94854b24ff03a5fe787dea6ec1350a6b79ceee04'
NEW='5fcea9c30c232c162da3774669c9e6b22e5bb931'
OVERLAY='c62b418988a14a5915dd183526fbf299a1ba2e2e'
EXTRA='backend/src/services/sandboxKeyAuthorization.js'
def git(repo,*args):
 return subprocess.check_output(['git','-C',str(repo),*args])
def check(repo):
 repo=Path(repo).resolve(strict=True)
 if not ((repo.is_relative_to(ROOT) and repo != ROOT) or (repo==Path('/var/www/getprio') and os.environ.get('CHECKOUT_OPERATOR_MODE')=='production')): raise ValueError('invalid operator root')
 if git(repo,'rev-parse','HEAD').decode().strip()!=OLD: raise ValueError('unexpected HEAD')
 if subprocess.run(['git','-C',str(repo),'symbolic-ref','-q','HEAD'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode!=1: raise ValueError('detached HEAD required')
 # Compare the entire real index to a canonical index constructed from OLD.
 with tempfile.TemporaryDirectory(prefix='canonical-index-') as d:
  env={**os.environ,'GIT_INDEX_FILE':str(Path(d)/'index')}
  subprocess.check_call(['git','-C',str(repo),'read-tree',OLD],env=env)
  canonical=subprocess.check_output(['git','-C',str(repo),'ls-files','--stage','-z'],env=env)
  if git(repo,'ls-files','--stage','-z') != canonical: raise ValueError('staged, intent-to-add, or unmerged index differs from baseline')
  canonical_flags=subprocess.check_output(['git','-C',str(repo),'ls-files','-v','-z'],env=env)
  if git(repo,'ls-files','-v','-z') != canonical_flags: raise ValueError('index flags differ from baseline')
 paths=git(repo,'diff','--name-only','-z',OLD,NEW,'--','.',' :(exclude)backend/src'.strip()).split(b'\0')[:-1]
 paths+=git(repo,'diff','--name-only','-z',OVERLAY,NEW,'--',EXTRA).split(b'\0')[:-1]
 if len(paths)!=19: raise ValueError('unexpected path inventory')
 for raw in paths:
  path=os.fsdecode(raw); p=repo/path
  for parent in list(p.parents)[:-1]:
   if parent==repo: break
   if parent.is_symlink(): raise ValueError('symlink ancestor: '+path)
  row=git(repo,'ls-tree','-z',OLD,'--',path)
  if not row:
   if os.path.lexists(p): raise ValueError('unexpected existing target: '+path)
   continue
  meta,name=row.rstrip(b'\0').split(b'\t',1); mode,typ,oid=meta.split()
  if name!=raw or typ!=b'blob' or mode not in (b'100644',b'100755'): raise ValueError('unsupported tracked object: '+path)
  try: st=p.lstat()
  except FileNotFoundError: raise ValueError('missing old path: '+path)
  if not stat.S_ISREG(st.st_mode) or bool(st.st_mode & 0o111)!=(mode==b'100755'): raise ValueError('wrong type or mode: '+path)
  if subprocess.check_output(['git','hash-object','--',str(p)]).strip()!=oid: raise ValueError('modified old path: '+path)
 return len(paths)
if __name__=='__main__':
 try: print('PASS synthetic preflight:',check(sys.argv[1]),'paths')
 except Exception as e: print('HOLD:',e); sys.exit(1)

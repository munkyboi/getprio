'use strict';
// Candidate only: integration and production activation remain prohibited until
// independent review. An operator must freeze every writer externally.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync}=require('node:child_process');
const SURFACES = Object.freeze({ frontend:'frontend/dist', customer:'frontend/dist-customer', vendor:'frontend/dist-vendor', platform:'platform-dashboard/dist', developer:'developer-portal/dist' });
const PRODUCTION_ROOT='/var/www/getprio';
// Independently observed host identity; revalidate before any future activation.
const PRODUCTION_MACHINE_SHA='a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94';
const PRODUCTION_STATE_PARENT='/root/getprio-runtime-lock';
function productionPaths(ctx) {
  if (!ctx || ctx.root!==PRODUCTION_ROOT || typeof ctx.stage!=='string' || typeof ctx.state!=='string') throw Error('Production path identity mismatch');
  const stageName=path.basename(ctx.stage), stateName=path.basename(ctx.state);
  const match=/^static-stage\.([a-f0-9]{24})$/.exec(stageName);
  if(!match || ctx.stage!==path.join(PRODUCTION_STATE_PARENT,stageName) || ctx.state!==path.join(PRODUCTION_STATE_PARENT,`static-state.${match[1]}`) || stateName!==`static-state.${match[1]}`) throw Error('Production path identity mismatch');
  return {root:PRODUCTION_ROOT,stage:ctx.stage,state:ctx.state};
}
function verifyProductionContext(ctx) {
  if(process.geteuid()!==0) throw Error('Root required');
  const selected=productionPaths(ctx);
  for(const dir of ['/','/root',PRODUCTION_STATE_PARENT,'/var','/var/www',PRODUCTION_ROOT]) ownedDirectory(dir,dir===PRODUCTION_STATE_PARENT);
  ownedDirectory(selected.stage,true);
  if(fs.realpathSync(selected.root)!==selected.root || fs.realpathSync(selected.stage)!==selected.stage) throw Error('Production path alias refused');
  if(fs.lstatSync(selected.state,{throwIfNoEntry:false})) ownedDirectory(selected.state,true);
  for(const relative of Object.values(SURFACES)) {
    let current=PRODUCTION_ROOT;
    for(const component of relative.split('/')) {
      current=path.join(current,component); ownedDirectory(current);
      if(fs.realpathSync(current)!==current) throw Error('Production destination alias refused');
    }
  }
  const machine=regular('/etc/machine-id');
  if(!machine || (machine.mode & 0o022) || hash(machine.bytes)!==PRODUCTION_MACHINE_SHA) throw Error('Machine identity mismatch');
  return selected;
}
const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
function syncDir(dir) { const fd=fs.openSync(dir,'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function ownedDirectory(dir, privateOnly=false) {
  const st=fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid!==process.geteuid() || (st.mode & (privateOnly ? 0o077 : 0o022))) throw Error('Unsafe directory');
}
function regular(file) {
  let fd;
  try { fd=fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch(e) { if(e.code==='ENOENT') return null; throw e; }
  try {
    const st=fs.fstatSync(fd);
    if (!st.isFile() || st.nlink!==1 || st.uid!==process.geteuid() || st.size>64*1024*1024) throw Error('Unsafe file');
    return { bytes:fs.readFileSync(fd), mode:st.mode & 0o777 };
  } finally { fs.closeSync(fd); }
}
function segments(rel) {
  if(typeof rel!=='string' || !rel || path.isAbsolute(rel) || rel.split('/').some(x=>!x || x==='.' || x==='..' || x.endsWith('.getprio-static-next'))) throw Error('Unsafe relative path');
  return rel.split('/');
}
function dirPath(root, rel, missing=false) {
  let current=root;
  for(const part of segments(rel)) {
    current=path.join(current,part);
    try { ownedDirectory(current); } catch(e) { if(missing && e.code==='ENOENT') return null; throw e; }
  }
  return current;
}
function enumerate(root, prefix='') {
  ownedDirectory(root);
  return fs.readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).flatMap((d)=>{
    const rel=prefix ? prefix+'/'+d.name : d.name;
    segments(rel);
    const full=path.join(root,d.name);
    if(d.isDirectory()) return enumerate(full,rel);
    const f=regular(full);
    if(!f || (f.mode & 0o022) || !(f.mode & 0o004)) throw Error('Unsafe staged file mode');
    return [{rel,sha:hash(f.bytes),mode:f.mode}];
  });
}
function writeExclusive(file, bytes, mode) {
  const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,mode);
  try { fs.fchmodSync(fd,mode); fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDir(path.dirname(file));
}
let fixtureTempCount=0;
function writeAtomic(file, bytes, mode) {
  const tmp=file+'.getprio-static-next';
  if(fs.existsSync(tmp) || fs.lstatSync(tmp,{throwIfNoEntry:false})) throw Error('Unresolved static temporary');
  writeExclusive(tmp,bytes,mode);
  if(process.geteuid()!==0 && ++fixtureTempCount===Number(process.env.GETPRIO_STATIC_FIXTURE_KILL_AFTER_TEMP || 0)) process.kill(process.pid,'SIGKILL');
  fs.renameSync(tmp,file); syncDir(path.dirname(file));
}
function stateOf(file) { const f=regular(file); return f ? {sha:hash(f.bytes),mode:f.mode} : null; }
// On success the inherited descriptor holds an exclusive flock at return.
// A competing holder may release between probes, allowing this function to
// acquire a new lock; continuous prior ownership is not established. Never
// treat this check as proof of a writer freeze or daemon quiescence.
function verifyInheritedFlock(lockPath, fd) {
  if(!Number.isInteger(fd) || fd<3) throw Error('Inherited lock descriptor required');
  if(process.geteuid()===0 && lockPath!=='/root/getprio-runtime-lock/writer.lock') throw Error('Production lock path mismatch');
  const named=fs.lstatSync(lockPath), held=fs.fstatSync(fd);
  if(!named.isFile() || named.isSymbolicLink() || named.uid!==process.geteuid() || named.nlink!==1 || (named.mode & 0o777)!==0o600 || named.ino!==held.ino || named.dev!==held.dev) throw Error('Inherited lock identity mismatch');
  const python=fs.realpathSync('/usr/bin/python3');
  if(process.geteuid()===0) {
    const tool=regular(python);
    if(!tool || (tool.mode & 0o022)) throw Error('Unsafe lock verifier executable');
    let parent=path.dirname(python);
    for(;;) { ownedDirectory(parent); if(parent==='/') break; parent=path.dirname(parent); }
  }
  const probe=fs.openSync(lockPath,fs.constants.O_RDWR|fs.constants.O_NOFOLLOW);
  try {
    const code="import fcntl,os,sys\na,b=os.fstat(3),os.fstat(4)\nif (a.st_dev,a.st_ino)!=(b.st_dev,b.st_ino): sys.exit(4)\ntry:\n fcntl.flock(4,fcntl.LOCK_SH|fcntl.LOCK_NB)\nexcept BlockingIOError: pass\nelse: sys.exit(2)\ntry: fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(3)";
    const result=spawnSync(python,['-I','-c',code],{stdio:['ignore','ignore','ignore',fd,probe],env:{PATH:'/usr/bin:/bin'},timeout:5000});
    const after=fs.lstatSync(lockPath), current=fs.fstatSync(fd);
    if(result.status!==0 || after.dev!==named.dev || after.ino!==named.ino || current.dev!==named.dev || current.ino!==named.ino) throw Error('Exclusive lock ownership not established');
  } finally { fs.closeSync(probe); }
}
function validateContext(ctx) {
  if(!ctx || !ctx.root || !ctx.stage || !ctx.state) throw Error('Missing context');
  const root=fs.realpathSync(ctx.root), stage=fs.realpathSync(ctx.stage);
  if(process.geteuid()===0) throw Error('Production integration is not yet enabled');
  if(!/^\/(?:private\/)?tmp\/getprio-static-transaction-[A-Za-z0-9]+$/.test(root) || stage!==path.join(root,'stage') || ctx.state!==path.join(ctx.root,'state')) throw Error('Synthetic context required');
  ownedDirectory(root,true); ownedDirectory(stage,true);
  return {root,stage,state:path.join(root,'state')};
}
function stagedInventory(ctx) {
  if(!same(fs.readdirSync(ctx.stage).sort(),Object.keys(SURFACES).sort())) throw Error('Unexpected stage surface inventory');
  const entries=[];
  for(const surface of Object.keys(SURFACES)) {
    const src=dirPath(ctx.stage,surface), files=enumerate(src);
    if(!files.some(item=>item.rel==='index.html')) throw Error('Surface index missing');
    for(const item of files) entries.push({surface,...item});
  }
  return entries;
}
function target(ctx, entry, missing=false) {
  if(!Object.hasOwn(SURFACES,entry.surface)) throw Error('Unknown surface');
  const parts=segments(entry.rel), parent=parts.slice(0,-1).join('/');
  const base=dirPath(ctx.root,SURFACES[entry.surface]);
  const dir=parent ? dirPath(base,parent,missing) : base;
  return dir ? path.join(dir,parts.at(-1)) : null;
}
function expectedState(record) { return record ? {sha:record.sha,mode:record.mode} : null; }
function same(a,b) { return JSON.stringify(a)===JSON.stringify(b); }
function prepareUnlocked(ctxInput, inventoryDigest) {
  const ctx=validateContext(ctxInput), entries=stagedInventory(ctx);
  if(!/^[a-f0-9]{64}$/.test(inventoryDigest) || hash(Buffer.from(JSON.stringify(entries)))!==inventoryDigest || !entries.length) throw Error('Inventory mismatch');
  if(fs.lstatSync(ctx.state,{throwIfNoEntry:false})) throw Error('Existing transaction');
  fs.mkdirSync(ctx.state,{mode:0o700}); syncDir(ctx.root);
  const records=[];
  for(const [i,e] of entries.entries()) {
    const dest=target(ctx,e,true), before=dest ? regular(dest) : null;
    if(before) writeExclusive(path.join(ctx.state,`${i}.before`),before.bytes,0o600);
    records.push({...e,old:before ? {sha:hash(before.bytes),mode:before.mode} : null});
  }
  const manifest=Buffer.from(JSON.stringify(records)); writeExclusive(path.join(ctx.state,'manifest'),manifest,0o600);
  return hash(manifest);
}
function load(ctxInput, anchor) {
  const ctx=validateContext(ctxInput); ownedDirectory(ctx.state,true);
  const m=regular(path.join(ctx.state,'manifest'));
  if(!m || !/^[a-f0-9]{64}$/.test(anchor) || hash(m.bytes)!==anchor) throw Error('Manifest mismatch');
  return {ctx,records:JSON.parse(m.bytes.toString('utf8'))};
}
function ensureDirs(ctx, entry) {
  const parts=segments(entry.rel); parts.pop();
  let current=dirPath(ctx.root,SURFACES[entry.surface]);
  for(const part of parts) {
    current=path.join(current,part);
    try { ownedDirectory(current); } catch(e) { if(e.code!=='ENOENT') throw e; fs.mkdirSync(current,{mode:0o755}); syncDir(path.dirname(current)); }
  }
}
function publishUnlocked(ctxInput, anchor) {
  const {ctx,records}=load(ctxInput,anchor), current=stagedInventory(ctx);
  if(!same(current,records.map(({surface,rel,sha,mode})=>({surface,rel,sha,mode})))) throw Error('Stage drift');
  const captured=records.map((r)=>{const f=regular(path.join(ctx.stage,r.surface,...segments(r.rel))); if(!f || !same({sha:hash(f.bytes),mode:f.mode},expectedState(r))) throw Error('Stage drift'); return f.bytes;});
  records.forEach(r=>{const p=target(ctx,r,true); if(!same(p ? stateOf(p) : null,r.old)) throw Error('Target drift');});
  records.forEach((r,i)=>{ensureDirs(ctx,r); const p=target(ctx,r); if(!same(stateOf(p),r.old)) throw Error('Target drift'); writeAtomic(p,captured[i],r.mode);});
}
function recoverUnlocked(ctxInput, anchor) {
  const {ctx,records}=load(ctxInput,anchor);
  const temporaries=[];
  records.forEach((r,i)=>{const p=target(ctx,r,true), state=p ? stateOf(p) : null; if(!same(state,r.old) && !same(state,expectedState(r))) throw Error('Target drift'); if(r.old){const before=regular(path.join(ctx.state,`${i}.before`)); if(!before || before.mode!==0o600 || hash(before.bytes)!==r.old.sha) throw Error('Before-image mismatch');} if(p){const tmp=p+'.getprio-static-next', temp=stateOf(tmp); if(temp && !same(temp,r.old) && !same(temp,expectedState(r))) throw Error('Unknown static temporary'); if(temp) temporaries.push(tmp);}});
  for(const tmp of temporaries){fs.unlinkSync(tmp);syncDir(path.dirname(tmp));}
  records.forEach((r,i)=>{const p=target(ctx,r,true); if(!p) return; if(r.old){const before=regular(path.join(ctx.state,`${i}.before`)); writeAtomic(p,before.bytes,r.old.mode);} else if(stateOf(p)){fs.unlinkSync(p);syncDir(path.dirname(p));}});
  // Created directories are deliberately retained until independently reviewed.
}
function withLock(input, action) {
  const {root}=validateContext(input), lock=path.join(root,'.static-transaction-lock');
  try { fs.mkdirSync(lock,{mode:0o700}); } catch(e) { if(e.code==='EEXIST') throw Error('Static writer lock held or stale'); throw e; }
  const st=fs.lstatSync(lock); syncDir(root);
  try { return action(); } finally {
    const current=fs.lstatSync(lock);
    if(current.ino!==st.ino || current.dev!==st.dev || !current.isDirectory()) throw Error('Static writer lock identity changed');
    fs.rmdirSync(lock); syncDir(root);
  }
}
const prepare=(ctx,...args)=>withLock(ctx,()=>prepareUnlocked(ctx,...args));
const publish=(ctx,...args)=>withLock(ctx,()=>publishUnlocked(ctx,...args));
const recover=(ctx,...args)=>withLock(ctx,()=>recoverUnlocked(ctx,...args));
module.exports={SURFACES,productionPaths,verifyProductionContext,verifyInheritedFlock,stagedInventory,prepare,publish,recover};

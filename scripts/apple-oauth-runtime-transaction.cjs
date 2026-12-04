'use strict';
// Dedicated, fixed-target production operation. The durable journal enables a
// later invocation to recover after an uncatchable process or host interruption.
const fs = require('node:fs');
const crypto = require('node:crypto');
const nodePath = require('node:path');
const { promisify } = require('node:util');
const { execFile, spawn } = require('node:child_process');
const exec = promisify(execFile);
const TARGET = 'online.getprio.web';
class JournalTransitionError extends Error {}
class Pm2OutcomeUncertainError extends Error {}
const IGNORE = new Set(['APPLE_CLIENT_ID', 'created_at', 'unstable_restarts', 'node_version', 'prev_restart_delay', 'exit_code', 'status']);

function comparable(env) {
  return Object.fromEntries(Object.entries(env).filter(([k,v]) => typeof v === 'string' && !IGNORE.has(k)).sort(([a],[b]) => a.localeCompare(b)));
}
function sameEnvironment(a,b,protectedKeys=[]) {
  const left=comparable(a),right=comparable(b);
  // PM2 7's documented CLI adds this manager-owned field on restart. Never
  // ignore it when it was already present or explicitly configured.
  if(!Object.hasOwn(a,'PM2_USAGE') && !protectedKeys.includes('PM2_USAGE') && b.PM2_USAGE==='CLI') delete right.PM2_USAGE;
  if(JSON.stringify(left) !== JSON.stringify(right))return false;
  return protectedKeys.every(k => k==='APPLE_CLIENT_ID' || a[k]===b[k]);
}
function prepare(source,dump,oldId,parseEnv) {
  if (!oldId || parseEnv(source).APPLE_CLIENT_ID !== oldId) throw Error('baseline mismatch');
  if((source.match(/^[ \t]*(?:export[ \t]+)?APPLE_CLIENT_ID[ \t]*(?:=|:)/gm)||[]).length!==1)throw Error('ambiguous environment');
  const parsed = JSON.parse(dump), apps = parsed.filter(x => x.name === 'getprio-api');
  if (parsed.length !== 1 || apps.length !== 1 || apps[0].APPLE_CLIENT_ID !== oldId || apps[0].env?.APPLE_CLIENT_ID !== oldId) throw Error('saved state mismatch');
  let count=0;
  const sourceNext = source.replace(/^([ \t]*(?:export[ \t]+)?APPLE_CLIENT_ID[ \t]*=[ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^#\r\n]*?)([ \t]*(?:#.*)?)(\r?)$/gm, (_,a,b,c) => { count++; return a+JSON.stringify(TARGET)+b+c; });
  if(count!==1 || parseEnv(sourceNext).APPLE_CLIENT_ID!==TARGET) throw Error('ambiguous environment');
  count=0;
  const dumpNext = dump.replace(/("APPLE_CLIENT_ID"\s*:\s*)"(?:\\.|[^"\\])*"/g, (_,a) => { count++; return a+JSON.stringify(TARGET); });
  if(count!==2) throw Error('ambiguous saved state');
  const next=JSON.parse(dumpNext); next[0].APPLE_CLIENT_ID=oldId; next[0].env.APPLE_CLIENT_ID=oldId;
  if(JSON.stringify(next)!==JSON.stringify(parsed)) throw Error('saved state collateral change');
  const oldValues=parseEnv(source),newValues=parseEnv(sourceNext); delete oldValues.APPLE_CLIENT_ID; delete newValues.APPLE_CLIENT_ID;
  if(JSON.stringify(oldValues)!==JSON.stringify(newValues))throw Error('environment collateral change');
  return {sourceNext,dumpNext};
}

async function transaction(io) {
  const pending = await io.readJournal();
  if(pending) {
    await io.recover(pending);
    await io.markRecovered();
    throw Error('previous interrupted transaction recovered; retry only after review');
  }
  const before = await io.capture();
  if(before.id === TARGET) throw Error('target already configured');
  const next = prepare(before.source,before.dump,before.id,io.parseEnv);
  await io.journal(before,next); // Must be durable before either file is changed.
  let mutated=false;
  try {
    await io.checkpoint();
    await io.assertUnchanged(before);
    mutated=true;
    await io.writeEnv(next.sourceNext,before.sourceMeta);
    await io.checkpoint();
    await io.writeDump(next.dumpNext,before.dumpMeta);
    await io.checkpoint();
    await io.restart(TARGET,before.pm2);
    await io.checkpoint();
    const after=await io.capture();
    if(after.id!==TARGET || after.pid===before.pid || after.source!==next.sourceNext || after.dump!==next.dumpNext || !sameEnvironment(before.pm2,after.pm2,Object.keys(io.parseEnv(before.source))) || !(await io.healthy())) throw Error('postcondition failed');
    await io.checkpoint();
    await io.markCompleted();
    return 'updated';
  } catch(error) {
    // Once a journal rename has occurred, a failed directory sync leaves its
    // durability uncertain. Preserve both runtime state and evidence for review.
    if(error instanceof JournalTransitionError || error instanceof Pm2OutcomeUncertainError) throw error;
    if(mutated) {
      await io.recover({before,next});
      await io.markRecovered();
    } else await io.markRecovered();
    throw error;
  }
}

module.exports = { TARGET, comparable, sameEnvironment, prepare, transaction };

function secureRead(path,owner=0) {
  const st=fs.lstatSync(path);
  if(!st.isFile() || st.isSymbolicLink() || st.uid!==owner || st.size>8*1024*1024) throw Error('unsafe source');
  return {text:fs.readFileSync(path,'utf8'),meta:{mode:st.mode&0o777,uid:st.uid,gid:st.gid}};
}
function stageDirectory(path,owner,create=false) {
  const targetDirectory=nodePath.dirname(path);
  const directory=targetDirectory+'.getprio-apple-oauth-tmp';
  if(create)try{fs.mkdirSync(directory,{mode:0o700})}catch(error){if(error.code!=='EEXIST')throw error}
  let st;try{st=fs.lstatSync(directory)}catch(error){if(error.code==='ENOENT'&&!create)return null;throw error}
  if(!st.isDirectory() || st.isSymbolicLink() || st.uid!==owner || (st.mode&0o777)!==0o700)throw Error('unsafe atomic staging directory');
  if(st.dev!==fs.statSync(targetDirectory).dev)throw Error('atomic staging must share target filesystem');
  return directory;
}
function cleanupAtomicTemps(paths,owner) {
  const groups=new Map();
  for(const path of paths){const directory=stageDirectory(path,owner);if(directory)groups.set(directory,[...(groups.get(directory)||[]),nodePath.basename(path)])}
  for(const [directory,bases] of groups) {
    const names=fs.readdirSync(directory);
    for(const name of names) {
      if(!bases.some(base=>name.startsWith(base+'.oauth-') && /^[0-9a-f]{24}$/.test(name.slice(base.length+7))))throw Error('unexpected atomic staging file');
      const file=nodePath.join(directory,name), st=fs.lstatSync(file);
      if(!st.isFile() || st.isSymbolicLink() || st.uid!==owner || st.nlink!==1 || (st.mode&0o022)!==0)throw Error('unsafe atomic staging file');
    }
    for(const name of names)fs.unlinkSync(nodePath.join(directory,name));
    const dir=fs.openSync(directory,'r');try{fs.fsyncSync(dir)}finally{fs.closeSync(dir)}
    fs.rmdirSync(directory);
  }
}
function atomicWrite(path,data,meta) {
  const staging=stageDirectory(path,meta.uid,true);
  const temp=nodePath.join(staging,nodePath.basename(path)+'.oauth-'+crypto.randomBytes(12).toString('hex'));
  let fd, failure;
  try {
    fd=fs.openSync(temp,'wx',0o600);fs.writeFileSync(fd,data);fs.fchmodSync(fd,meta.mode);fs.fchownSync(fd,meta.uid,meta.gid);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(temp,path);
    const dir=fs.openSync(require('node:path').dirname(path),'r');try{fs.fsyncSync(dir)}finally{fs.closeSync(dir)}
  } catch(error) { failure=error; }
  finally {
    if(fd!==undefined)try{fs.closeSync(fd)}catch(error){failure ||= error}
    try{fs.unlinkSync(temp)}catch(error){if(error.code!=='ENOENT')failure ||= error}
    try{fs.rmdirSync(staging)}catch(error){if(error.code!=='ENOENT' && error.code!=='ENOTEMPTY')failure ||= error}
  }
  if(failure)throw failure;
}
function durableRename(from,to,filesystem=fs) {
  filesystem.renameSync(from,to);
  try {
    const dir=filesystem.openSync(require('node:path').dirname(from),'r');
    try{filesystem.fsyncSync(dir)}finally{filesystem.closeSync(dir)}
  } catch(error) { throw new JournalTransitionError('journal transition durability uncertain', {cause:error}); }
}
function lockedCommand(file,args,opts,lockFd,onSpawn) {
  return new Promise((resolve,reject)=>{
    const child=spawn(file,args,{...opts,stdio:['ignore','pipe','pipe',lockFd]});
    if(onSpawn)onSpawn(child.pid);
    let output='',size=0,failure;
    const timer=setTimeout(()=>{failure ||= new Pm2OutcomeUncertainError('runtime command timeout');child.kill('SIGTERM')},30000);
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{size+=chunk.length;if(size>16*1024*1024){failure ||= new Pm2OutcomeUncertainError('runtime command output too large');child.kill('SIGTERM')}else output+=chunk.toString()});
    child.on('error',error=>{failure ||= new Pm2OutcomeUncertainError('runtime command outcome uncertain', {cause:error})});
    child.on('close',code=>{clearTimeout(timer);if(failure)reject(failure);else if(code===0)resolve(output);else reject(new Pm2OutcomeUncertainError('runtime command outcome uncertain'))});
  });
}
function verifiedLockFd() {
  const lockFd=Number(process.env.GETPRIO_RUNTIME_LOCK_FD);
  if(!Number.isInteger(lockFd)||lockFd<3)throw Error('runtime lock not held');
  const held=fs.fstatSync(lockFd),named=fs.lstatSync('/root/getprio-runtime-lock/writer.lock');
  if(held.dev!==named.dev||held.ino!==named.ino)throw Error('runtime lock not held');
  return lockFd;
}
function runtime(options={}) {
  const root=options.root || '/root/getprio-apple-oauth-recovery', journal=root+'/pending.json';
  const envFile=options.envFile || '/var/www/getprio/.env', dumpFile=options.dumpFile || '/root/.pm2/dump.pm2';
  const dotenv=options.dotenv || require('/var/www/getprio/node_modules/dotenv');
  const owner=options.owner ?? 0, group=options.group ?? 0, procRoot=options.procRoot || '/proc';
  const expectedHome=options.expectedHome || '/root', expectedPm2Home=options.expectedPm2Home || '/root/.pm2';
  const expectedSha=options.expectedSha || process.env.EXPECTED_DEPLOY_SHA || '';
  if(!/^[0-9a-f]{40}$/.test(expectedSha))throw Error('expected deployment identity required');
  const inheritedLockFd=options.command?null:verifiedLockFd();
  let cancelled=false;
  if(!options.noSignals)for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,()=>{cancelled=true});
  const command=options.command || (async(file,args,opts={})=>(await exec(file,args,{encoding:'utf8',timeout:30000,maxBuffer:16*1024*1024,...opts})).stdout);
  async function current(allowOffline=false) {
    const processes=JSON.parse(await command('/usr/bin/pm2',['jlist'])).filter(x=>x.name==='getprio-api');
    if(processes.length!==1 || (!allowOffline && (processes[0].pm2_env.status!=='online' || !processes[0].pid)))throw Error('unexpected process');
    const proc=processes[0],e=proc.pm2_env;
    if(e.HOME!==expectedHome || e.PM2_HOME!==expectedPm2Home || !e.PATH)throw Error('unexpected process environment');
    const source=secureRead(envFile,owner),dump=secureRead(dumpFile,owner);
    if(source.meta.mode!==0o600)throw Error('unsafe environment permissions');
    if(proc.pid && e.status==='online') {
      const raw=Object.fromEntries(fs.readFileSync(procRoot+'/'+proc.pid+'/environ','utf8').split('\0').filter(x=>x.includes('=')).map(x=>{let i=x.indexOf('=');return[x.slice(0,i),x.slice(i+1)]}));
      const oauthKeys=Object.keys({...raw,...e}).filter(k=>/^(?:GOOGLE|FACEBOOK|APPLE)_/.test(k));
      const protectedKeys=new Set([...Object.keys(dotenv.parse(source.text)),...oauthKeys,'APPLE_CLIENT_ID']);
      if([...protectedKeys].some(k=>typeof e[k]!=='string' || raw[k]!==e[k]))throw Error('process environment mismatch');
    }
    return {id:e.APPLE_CLIENT_ID,pid:proc.pid,online:e.status==='online',source:source.text,dump:dump.text,sourceMeta:source.meta,dumpMeta:dump.meta,pm2:e};
  }
  function ensureRoot() {
    try{fs.mkdirSync(root,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
    const st=fs.lstatSync(root);
    if(!st.isDirectory() || st.isSymbolicLink() || st.uid!==owner || (st.mode&0o777)!==0o700)throw Error('unsafe recovery directory');
  }
  async function restart(value,env) {
    const args=['restart','getprio-api','--update-env'],opts={env:{HOME:env.HOME,PATH:env.PATH,PM2_HOME:env.PM2_HOME,APPLE_CLIENT_ID:value}};
    if(options.command)await command('/usr/bin/pm2',args,opts);
    else {
      await lockedCommand('/usr/bin/pm2',args,opts,inheritedLockFd);
    }
  }
  async function healthy() {
    for(let i=0;i<8;i++){
      try { const response=JSON.parse(await command('/usr/bin/curl',['-fsS','--max-time','5','https://api.getprio.online/api/health']));if(response.status==='ok' && response.deploymentSha===expectedSha)return true; }catch(_){}
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    return false;
  }
  return {
    parseEnv:dotenv.parse,
    readJournal:async()=>{ensureRoot();cleanupAtomicTemps([envFile,dumpFile,journal],owner);try{const saved=secureRead(journal,owner);if(saved.meta.mode!==0o600)throw Error('unsafe journal permissions');return JSON.parse(saved.text)}catch(e){if(e.code==='ENOENT')return null;throw e}},
    capture:current,
    journal:async(before,next)=>{ensureRoot();const data=JSON.stringify({before,next});if(Buffer.byteLength(data)>8*1024*1024)throw Error('recovery journal too large');atomicWrite(journal,data,{mode:0o600,uid:owner,gid:group})},
    checkpoint:async()=>{await new Promise(resolve=>setImmediate(resolve));if(cancelled)throw Error('interrupted')},
    assertUnchanged:async(before)=>{const now=await current();if(now.pid!==before.pid || now.id!==before.id || now.source!==before.source || now.dump!==before.dump || JSON.stringify(now.sourceMeta)!==JSON.stringify(before.sourceMeta) || JSON.stringify(now.dumpMeta)!==JSON.stringify(before.dumpMeta) || !sameEnvironment(before.pm2,now.pm2,Object.keys(dotenv.parse(before.source))) || !(await healthy()))throw Error('concurrent drift or deployment mismatch')},
    writeEnv:async(data,meta)=>atomicWrite(envFile,data,meta),
    writeDump:async(data,meta)=>atomicWrite(dumpFile,data,meta),
    restart,
    healthy,
    recover:async(entry)=>{
      const {before,next}=entry, now=await current(true);
      if(![before.source,next.sourceNext].includes(now.source) || ![before.dump,next.dumpNext].includes(now.dump) || JSON.stringify(now.sourceMeta)!==JSON.stringify(before.sourceMeta) || JSON.stringify(now.dumpMeta)!==JSON.stringify(before.dumpMeta) || ![before.id,TARGET].includes(now.id) || !sameEnvironment(before.pm2,now.pm2,Object.keys(dotenv.parse(before.source))))throw Error('recovery drift');
      atomicWrite(envFile,before.source,before.sourceMeta);atomicWrite(dumpFile,before.dump,before.dumpMeta);
      if(now.id!==before.id || !now.online)await restart(before.id,before.pm2);
      const restored=await current();
      if(restored.id!==before.id || restored.source!==before.source || restored.dump!==before.dump || !sameEnvironment(before.pm2,restored.pm2,Object.keys(dotenv.parse(before.source))) || !(await healthy()))throw Error('recovery verification failed');
    },
    markRecovered:async()=>{const dest=root+'/recovered-'+Date.now()+'.json';durableRename(journal,dest)},
    markCompleted:async()=>{const dest=root+'/completed-'+Date.now()+'.json';durableRename(journal,dest)},
  };
}

module.exports.runtime = runtime;
module.exports.durableRename = durableRename;
module.exports.lockedCommand = lockedCommand;

if(require.main===module || process.argv[1]==='-') {
  if(process.getuid?.()!==0){console.error('runtime operation requires root');process.exitCode=1}
  else transaction(runtime()).then(()=>console.log('Apple runtime update verified')).catch(()=>{console.error('Apple runtime operation did not complete; inspect private recovery journal');process.exitCode=1});
}

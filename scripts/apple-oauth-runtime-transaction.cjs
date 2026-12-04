'use strict';
// Dedicated, fixed-target production operation. The durable journal enables a
// later invocation to recover after an uncatchable process or host interruption.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const exec = promisify(execFile);
const TARGET = 'online.getprio.web';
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
function atomicWrite(path,data,meta) {
  const temp=path+'.oauth-'+crypto.randomBytes(12).toString('hex');
  let fd, failure;
  try {
    fd=fs.openSync(temp,'wx',0o600);fs.writeFileSync(fd,data);fs.fchmodSync(fd,meta.mode);fs.fchownSync(fd,meta.uid,meta.gid);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(temp,path);
    const dir=fs.openSync(require('node:path').dirname(path),'r');try{fs.fsyncSync(dir)}finally{fs.closeSync(dir)}
  } catch(error) { failure=error; }
  finally {
    if(fd!==undefined)try{fs.closeSync(fd)}catch(error){failure ||= error}
    try{fs.unlinkSync(temp)}catch(error){if(error.code!=='ENOENT')failure ||= error}
  }
  if(failure)throw failure;
}
function runtime(options={}) {
  const root=options.root || '/root/getprio-apple-oauth-recovery', journal=root+'/pending.json';
  const envFile=options.envFile || '/var/www/getprio/.env', dumpFile=options.dumpFile || '/root/.pm2/dump.pm2';
  const dotenv=options.dotenv || require('/var/www/getprio/node_modules/dotenv');
  const owner=options.owner ?? 0, group=options.group ?? 0, procRoot=options.procRoot || '/proc';
  const expectedHome=options.expectedHome || '/root', expectedPm2Home=options.expectedPm2Home || '/root/.pm2';
  const expectedSha=options.expectedSha || process.env.EXPECTED_DEPLOY_SHA || '';
  if(!/^[0-9a-f]{40}$/.test(expectedSha))throw Error('expected deployment identity required');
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
    await command('/usr/bin/pm2',['restart','getprio-api','--update-env'],{env:{HOME:env.HOME,PATH:env.PATH,PM2_HOME:env.PM2_HOME,APPLE_CLIENT_ID:value}});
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
    readJournal:async()=>{ensureRoot();try{const saved=secureRead(journal,owner);if(saved.meta.mode!==0o600)throw Error('unsafe journal permissions');return JSON.parse(saved.text)}catch(e){if(e.code==='ENOENT')return null;throw e}},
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
    markRecovered:async()=>{const dest=root+'/recovered-'+Date.now()+'.json';fs.renameSync(journal,dest)},
    markCompleted:async()=>{const dest=root+'/completed-'+Date.now()+'.json';fs.renameSync(journal,dest)},
  };
}

module.exports.runtime = runtime;

if(require.main===module || process.argv[1]==='-') {
  if(process.getuid?.()!==0){console.error('runtime operation requires root');process.exitCode=1}
  else transaction(runtime()).then(()=>console.log('Apple runtime update verified')).catch(()=>{console.error('Apple runtime operation did not complete; inspect private recovery journal');process.exitCode=1});
}

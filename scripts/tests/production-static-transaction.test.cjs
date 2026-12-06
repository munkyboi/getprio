'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path'), crypto=require('node:crypto'), cp=require('node:child_process');
const txn=require('../production-static-transaction.cjs');
const hash=(x)=>crypto.createHash('sha256').update(x).digest('hex');
function fixture() {
  const root=fs.mkdtempSync('/tmp/getprio-static-transaction-');
  const stage=path.join(root,'stage'),state=path.join(root,'state'); fs.mkdirSync(stage,{mode:0o700});
  for(const [surface,dest] of Object.entries(txn.SURFACES)) {
    fs.mkdirSync(path.join(root,dest),{recursive:true,mode:0o755}); fs.mkdirSync(path.join(stage,surface),{mode:0o755});
    fs.writeFileSync(path.join(root,dest,'index.html'),'old-'+surface,{mode:0o644});
    fs.writeFileSync(path.join(stage,surface,'index.html'),'new-'+surface,{mode:0o644});
  }
  fs.mkdirSync(path.join(stage,'vendor','assets')); fs.writeFileSync(path.join(stage,'vendor','assets','a.js'),'new-asset',{mode:0o644});
  return {root,stage,state};
}
function setup(ctx) { const inventory=txn.stagedInventory(ctx); return txn.prepare(ctx,hash(Buffer.from(JSON.stringify(inventory)))); }
test('publishes and restores five surfaces, retaining newly created directories',()=>{
  const c=fixture(); try { const anchor=setup(c); txn.publish(c,anchor);
    for(const [s,d] of Object.entries(txn.SURFACES)) assert.equal(fs.readFileSync(path.join(c.root,d,'index.html'),'utf8'),'new-'+s);
    txn.recover(c,anchor);
    for(const [s,d] of Object.entries(txn.SURFACES)) assert.equal(fs.readFileSync(path.join(c.root,d,'index.html'),'utf8'),'old-'+s);
    assert.equal(fs.existsSync(path.join(c.root,txn.SURFACES.vendor,'assets','a.js')),false);
    assert.equal(fs.existsSync(path.join(c.root,txn.SURFACES.vendor,'assets')),true);
  } finally { fs.rmSync(c.root,{recursive:true,force:true}); }
});
test('refuses stage tampering and live drift before publication',()=>{
  for(const kind of ['stage','live']) {const c=fixture(); try {const anchor=setup(c); const p=kind==='stage'?path.join(c.stage,'vendor/index.html'):path.join(c.root,txn.SURFACES.vendor,'index.html'); fs.writeFileSync(p,'foreign'); assert.throws(()=>txn.publish(c,anchor),/drift/i); assert.equal(fs.readFileSync(p,'utf8'),'foreign'); assert.equal(fs.readFileSync(path.join(c.root,txn.SURFACES.frontend,'index.html'),'utf8'),'old-frontend');} finally {fs.rmSync(c.root,{recursive:true,force:true});}}
});
test('recognized interrupted temporary is removed; unknown temporary is preserved',()=>{
  for(const known of [true,false]) {const c=fixture(); try {const anchor=setup(c); const temp=path.join(c.root,txn.SURFACES.vendor,'index.html.getprio-static-next'); fs.writeFileSync(temp,known?'new-vendor':'foreign',{mode:0o644}); if(known){txn.recover(c,anchor);assert.equal(fs.existsSync(temp),false);}else{assert.throws(()=>txn.recover(c,anchor),/Unknown/);assert.equal(fs.readFileSync(temp,'utf8'),'foreign');}} finally {fs.rmSync(c.root,{recursive:true,force:true});}}
});
test('bad manifest anchor and unrecognized state stop before writes',()=>{
  const c=fixture(); try {const anchor=setup(c); assert.throws(()=>txn.publish(c,'0'.repeat(64)),/Manifest/); fs.writeFileSync(path.join(c.root,txn.SURFACES.vendor,'index.html'),'foreign'); assert.throws(()=>txn.recover(c,anchor),/drift/i); assert.equal(fs.readFileSync(path.join(c.root,txn.SURFACES.frontend,'index.html'),'utf8'),'old-frontend');} finally {fs.rmSync(c.root,{recursive:true,force:true});}
});
test('refuses root, arbitrary directories, and symlink staged assets',()=>{
  const c=fixture(); try {fs.unlinkSync(path.join(c.stage,'vendor/index.html'));fs.symlinkSync('/etc/passwd',path.join(c.stage,'vendor/index.html'));assert.throws(()=>txn.stagedInventory(c));assert.throws(()=>txn.prepare({...c,root:'/'},'0'.repeat(64)));} finally {fs.rmSync(c.root,{recursive:true,force:true});}
});

test('stale or active cooperative lock preserves data',()=>{
 const c=fixture();try{fs.mkdirSync(path.join(c.root,'.static-transaction-lock'),{mode:0o700});assert.throws(()=>setup(c),/lock held or stale/);assert.equal(fs.readFileSync(path.join(c.root,txn.SURFACES.frontend,'index.html'),'utf8'),'old-frontend');}finally{fs.rmSync(c.root,{recursive:true,force:true});}
});

test('requires an index for each surface before transaction creation',()=>{
 const c=fixture();try{fs.unlinkSync(path.join(c.stage,'developer/index.html'));assert.throws(()=>setup(c),/index missing/);assert.equal(fs.existsSync(c.state),false);}finally{fs.rmSync(c.root,{recursive:true,force:true});}
});

test('rejects extra staged surface before transaction creation',()=>{
 const c=fixture();try{fs.mkdirSync(path.join(c.stage,'unexpected'));assert.throws(()=>setup(c),/Unexpected stage surface/);assert.equal(fs.existsSync(c.state),false);}finally{fs.rmSync(c.root,{recursive:true,force:true});}
});

test('SIGKILL during publication holds lock until quiescence and recovers',()=>{
 const c=fixture();try{const anchor=setup(c);const child=cp.spawnSync(process.execPath,['-e',"require(process.argv[1]).publish(JSON.parse(process.argv[2]),process.argv[3])",require.resolve('../production-static-transaction.cjs'),JSON.stringify(c),anchor],{env:{...process.env,GETPRIO_STATIC_FIXTURE_KILL_AFTER_TEMP:'2'},timeout:10000});
  assert.equal(child.signal,'SIGKILL');assert.equal(fs.readFileSync(path.join(c.root,txn.SURFACES.frontend,'index.html'),'utf8'),'new-frontend');assert.throws(()=>txn.recover(c,anchor),/lock held or stale/);
  fs.rmdirSync(path.join(c.root,'.static-transaction-lock'));txn.recover(c,anchor);
  for(const [s,d] of Object.entries(txn.SURFACES))assert.equal(fs.readFileSync(path.join(c.root,d,'index.html'),'utf8'),'old-'+s);
 }finally{fs.rmSync(c.root,{recursive:true,force:true});}
});

test('production paths require fixed roots and matching 24-hex transaction IDs',()=>{
 const id='a'.repeat(24), good={root:'/var/www/getprio',stage:'/root/getprio-runtime-lock/static-stage.'+id,state:'/root/getprio-runtime-lock/static-state.'+id};
 assert.deepEqual(txn.productionPaths(good),good);
 for(const c of [{...good,root:'/tmp'}, {...good,stage:good.stage+'/..'}, {...good,state:'/root/getprio-runtime-lock/static-state.'+'b'.repeat(24)}, {...good,stage:'/tmp/static-stage.'+id}, {...good,stage:'/root/getprio-runtime-lock/static-stage.'+'A'.repeat(24)}]) assert.throws(()=>txn.productionPaths(c),/identity/);
 if(process.geteuid()!==0) assert.throws(()=>txn.verifyProductionContext(good),/Root required/);
});
test('production context validates owner, private stage, aliases and machine digest',()=>{
 const code=String.raw`
const assert=require('node:assert/strict'), fs=require('node:fs'), crypto=require('node:crypto'), txn=require(process.argv[1]);
const id='a'.repeat(24), machine=Buffer.from('synthetic-machine');
const ctx={root:'/var/www/getprio',stage:'/root/getprio-runtime-lock/static-stage.'+id,state:'/root/getprio-runtime-lock/static-state.'+id};
let scenario='good';process.geteuid=()=>0;
fs.lstatSync=(p)=>{if(p===ctx.state)return undefined;const privateDir=p==='/root/getprio-runtime-lock'||p===ctx.stage;return {isDirectory:()=>true,isSymbolicLink:()=>scenario==='alias'&&p===ctx.stage || scenario==='destination-alias'&&p==='/var/www/getprio/frontend/dist',uid:scenario==='owner'&&p===ctx.stage?1:0,mode:scenario==='mode'&&p===ctx.stage || scenario==='destination-mode'&&p==='/var/www/getprio/frontend/dist'?0o777:privateDir?0o700:0o755};};
fs.realpathSync=(p)=>p;crypto.createHash=()=>({update(){return this},digest(){return scenario==='machine'?'0'.repeat(64):'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94'}});fs.openSync=()=>900;fs.fstatSync=()=>({isFile:()=>true,nlink:1,uid:0,size:machine.length,mode:0o644});fs.readFileSync=()=>machine;fs.closeSync=()=>{};
assert.equal(txn.verifyProductionContext(ctx).root,ctx.root);
for(const x of ['alias','owner','mode','destination-alias','destination-mode','machine']){scenario=x;assert.throws(()=>txn.verifyProductionContext(ctx));}
scenario='good';assert.equal(txn.verifyProductionContext({...ctx,machineSha:'0'.repeat(64)}).root,ctx.root);
`;
 const result=cp.spawnSync(process.execPath,['-e',code,require.resolve('../production-static-transaction.cjs')],{encoding:'utf8',timeout:5000});
 assert.equal(result.status,0,result.stderr);
});
test('production boundary requires inherited exclusive flock and bootstrap',()=>{
 const code=String.raw`
const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto'),txn=require(process.argv[1]);
const id='a'.repeat(24),ctx={root:'/var/www/getprio',stage:'/root/getprio-runtime-lock/static-stage.'+id,state:'/root/getprio-runtime-lock/static-state.'+id};
const expected=fs.readFileSync(require.resolve(process.argv[1]),'utf8').match(/const PRODUCTION_MACHINE_SHA='([a-f0-9]{64})';/)[1];
let scenario='good';process.geteuid=()=>0;
const file=(mode=0o600,ino=4)=>({isFile:()=>true,isDirectory:()=>false,isSymbolicLink:()=>false,uid:0,mode,nlink:1,dev:2,ino,size:64});
fs.lstatSync=(p)=>{if(p===ctx.state||p.endsWith('/installation.pending'))return scenario==='install-pending'&&p.endsWith('/installation.pending')?file():undefined;if(p.endsWith('/writer.lock'))return file(0o600,scenario==='lock-replaced'?5:4);const priv=p==='/root/getprio-runtime-lock'||p===ctx.stage;return {isDirectory:()=>true,isSymbolicLink:()=>false,uid:0,mode:priv?0o700:0o755};};
fs.realpathSync=p=>p;crypto.createHash=()=>({update(){return this},digest(){return expected}});
fs.openSync=(p)=>String(p).endsWith('/machine-id')?901:String(p).endsWith('/installation.complete')?902:903;
fs.fstatSync=fd=>fd===5?file():file(fd===901?0o644:0o600);
fs.readFileSync=fd=>typeof fd==='string'?'pos:\t0\n'+(scenario==='no-lock'?'':'lock:\t1: FLOCK ADVISORY '+(scenario==='shared-lock'?'READ':'WRITE')+' 42 00:29:4 0 EOF\n'):fd===902?Buffer.from(scenario==='bad-complete'?'bad':'getprio-runtime-lock-v1\n'):Buffer.from('fixture');fs.closeSync=()=>{};
assert.deepEqual(txn.verifyProductionBoundary(ctx,5),ctx);
for(const value of ['lock-replaced','install-pending','bad-complete','no-lock','shared-lock']){scenario=value;assert.throws(()=>txn.verifyProductionBoundary(ctx,5));}
scenario='good';assert.throws(()=>txn.verifyProductionBoundary(ctx,2),/descriptor/);assert.throws(()=>txn.prepare(ctx,'a'.repeat(64)),/not yet enabled/);
`;
 const result=cp.spawnSync(process.execPath,['-e',code,require.resolve('../production-static-transaction.cjs')],{encoding:'utf8',timeout:5000});
 assert.equal(result.status,0,result.stderr);
});
test('writer lock remains held by executor if supervisor is killed',async()=>{
 const c=fixture(); let supervisor, executorPid;
 const wait=async(fn,ms)=>{const end=Date.now()+ms;while(Date.now()<end){if(fn())return;await new Promise(r=>setTimeout(r,20));}throw Error('fixture timeout');};
 const alive=(pid)=>{try{process.kill(pid,0);return true;}catch(e){if(e.code==='ESRCH')return false;throw e;}};
 try {
  const anchor=setup(c), script=path.join(__dirname,'../getprio-runtime-lock.py'), lock=path.join(c.root,'runtime','writer.lock');
  const code="const fs=require('fs'),t=require(process.argv[1]),c=JSON.parse(process.argv[2]);fs.fstatSync(Number(process.env.GETPRIO_RUNTIME_LOCK_FD));fs.writeFileSync(c.root+'/child-pid',String(process.pid));fs.writeFileSync(c.root+'/child-ready','1');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1200);t.publish(c,process.argv[3]);fs.writeFileSync(c.root+'/child-done','1');";
  supervisor=cp.spawn('/usr/bin/python3',['-I',script,'--lock-file',lock,'--timeout','3','--',process.execPath,'-e',code,require.resolve('../production-static-transaction.cjs'),JSON.stringify(c),anchor],{stdio:'ignore'});
  await wait(()=>fs.existsSync(path.join(c.root,'child-ready')) && fs.existsSync(path.join(c.root,'child-pid')),10000);
  executorPid=Number(fs.readFileSync(path.join(c.root,'child-pid'),'utf8'));
  if(!Number.isSafeInteger(executorPid)||executorPid<=1)throw Error('invalid owned fixture child');
  supervisor.kill('SIGKILL'); await new Promise(r=>supervisor.once('exit',r));
  const probe="import fcntl,os,sys; f=os.open(sys.argv[1],os.O_RDWR);\ntry: fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(7)";
  assert.equal(cp.spawnSync('/usr/bin/python3',['-I','-c',probe,path.join(c.root,'runtime','writer.lock')],{timeout:5000}).status,7);
  await wait(()=>fs.existsSync(path.join(c.root,'child-done')),10000);
  await wait(()=>cp.spawnSync('/usr/bin/python3',['-I','-c',probe,path.join(c.root,'runtime','writer.lock')],{timeout:5000}).status===0,5000);
  assert.equal(fs.readFileSync(path.join(c.root,txn.SURFACES.frontend,'index.html'),'utf8'),'new-frontend');
  assert.equal(fs.existsSync(path.join(c.root,'runtime','operation.pending')),true);
  const again=cp.spawnSync('/usr/bin/python3',['-I',script,'--lock-file',lock,'--timeout','1','--','/usr/bin/true'],{timeout:5000,encoding:'utf8'});
  assert.notEqual(again.status,0); assert.match(again.stderr,/previous runtime operation requires operator review/);
 } finally {
  if(supervisor && supervisor.exitCode===null && supervisor.signalCode===null) {
   const stopped=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Fixture supervisor still alive; retain '+c.root)),5000);supervisor.once('exit',()=>{clearTimeout(timer);resolve();});});
   supervisor.kill('SIGTERM');await stopped;
  }
  if(!executorPid && fs.existsSync(path.join(c.root,'child-pid'))) executorPid=Number(fs.readFileSync(path.join(c.root,'child-pid'),'utf8'));
  if(!executorPid || !Number.isSafeInteger(executorPid) || executorPid<=1) throw Error('Fixture child identity uncertain; retain '+c.root);
  try {await wait(()=>!alive(executorPid),10000);} catch {throw Error('Fixture child still alive; retain '+c.root);}
  fs.rmSync(c.root,{recursive:true,force:true});
 }
});

test('state parent fsync failure stops preparation before publishing',()=>{
 const c=fixture(), original=fs.fsyncSync;
 fs.mkdirSync(path.join(c.root,'state-parent'),{mode:0o700}); c.state=path.join(c.root,'state-parent','state');
 try {
  const parent=fs.statSync(path.dirname(c.state)); let injected=false;
  fs.fsyncSync=(fd)=>{const info=fs.fstatSync(fd); if(!injected && fs.existsSync(c.state) && info.dev===parent.dev && info.ino===parent.ino){injected=true;throw new Error('injected state parent fsync failure');} return original(fd);};
  assert.throws(()=>setup(c),/injected state parent fsync failure/); assert.equal(injected,true);
  assert.equal(fs.readFileSync(path.join(c.root,txn.SURFACES.frontend,'index.html'),'utf8'),'old-frontend');
 } finally {fs.fsyncSync=original;fs.rmSync(c.root,{recursive:true,force:true});}
});

test('separate state parent supports recovery and rejects unsafe permissions',()=>{
 const c=fixture(); fs.mkdirSync(path.join(c.root,'state-parent'),{mode:0o700}); c.state=path.join(c.root,'state-parent','state');
 try { const anchor=setup(c); txn.publish(c,anchor); txn.recover(c,anchor);
  assert.equal(fs.readFileSync(path.join(c.root,txn.SURFACES.vendor,'index.html'),'utf8'),'old-vendor');
  fs.chmodSync(path.dirname(c.state),0o777); assert.throws(()=>txn.recover(c,anchor),/Unsafe directory/);
 } finally {fs.chmodSync(path.dirname(c.state),0o700);fs.rmSync(c.root,{recursive:true,force:true});}
});

test('synthetic root aliases are resolved before recovery state creation',()=>{
 const c=fixture(), alias=c.root+'-alias', original=fs.mkdirSync; fs.symlinkSync(c.root,alias);
 const alt={root:alias,stage:path.join(alias,'stage'),state:path.join(alias,'state')}; let created;
 try { fs.mkdirSync=(p,...args)=>{if(String(p).endsWith('/state'))created=String(p);return original(p,...args);};
  setup(alt); assert.equal(created,path.join(fs.realpathSync(c.root),'state'));
 } finally {fs.mkdirSync=original;fs.unlinkSync(alias);fs.rmSync(c.root,{recursive:true,force:true});}
});

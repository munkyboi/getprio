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

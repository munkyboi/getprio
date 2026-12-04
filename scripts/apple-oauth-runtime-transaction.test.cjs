'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const {transaction,TARGET,prepare}=require('./apple-oauth-runtime-transaction.cjs');
const parseEnv=s=>Object.fromEntries(s.split('\n').filter(Boolean).map(line=>{const i=line.indexOf('=');let v=line.slice(i+1);if(v.startsWith('"'))v=JSON.parse(v);return [line.slice(0,i),v]}));
function fake(failpoint) {
  const source='APPLE_CLIENT_ID=old\nSECRET=synthetic\n';
  const dump=JSON.stringify([{name:'getprio-api',APPLE_CLIENT_ID:'old',env:{APPLE_CLIENT_ID:'old',SECRET:'synthetic'}}]);
  const baseline={id:'old',pid:100,source,dump,sourceMeta:{},dumpMeta:{},pm2:{APPLE_CLIENT_ID:'old',SECRET:'synthetic'}};
  let current=structuredClone(baseline), journal=null, calls=[];
  function step(name){calls.push(name);if(failpoint===name)throw Error('injected');}
  return { baseline,calls,getCurrent:()=>current,getJournal:()=>journal,parseEnv,
    readJournal:async()=>journal, journal:async(before,next)=>{step('journal');journal={before:structuredClone(before),next}},
    capture:async()=>structuredClone(current), checkpoint:async()=>step('checkpoint-'+calls.filter(x=>x.startsWith('checkpoint-')).length),
    assertUnchanged:async()=>step('drift'), writeEnv:async(s)=>{step('env');current.source=s}, writeDump:async(s)=>{step('dump');current.dump=s},
    restart:async(id)=>{step('restart');current.id=id;current.pid++;current.pm2.APPLE_CLIENT_ID=id}, healthy:async()=>{step('health');return true},
    markCompleted:async()=>{step('complete');journal=null},markRecovered:async()=>{journal=null},
    recover:async(j)=>{calls.push('recover');current=structuredClone(j.before);current.pid++},
  };
}
test('updates only the fixed target and preserves unrelated settings',async()=>{const io=fake();assert.equal(await transaction(io),'updated');assert.equal(io.getCurrent().id,TARGET);assert.equal(io.getCurrent().pm2.SECRET,'synthetic');assert.equal(io.getJournal(),null)});
for(const point of ['journal','checkpoint-0','drift','env','checkpoint-1','dump','checkpoint-2','restart','checkpoint-3','health','checkpoint-4','complete']) test(`restores snapshot after ${point} failure`,async()=>{const io=fake(point);await assert.rejects(transaction(io));const a=io.getCurrent(),b=io.baseline;assert.equal(a.source,b.source);assert.equal(a.dump,b.dump);assert.equal(a.id,b.id);assert.equal(a.pm2.SECRET,b.pm2.SECRET);assert.equal(io.getJournal(),null)});
test('rejects duplicate saved target values and preserves source',()=>{assert.throws(()=>prepare('APPLE_CLIENT_ID=old\nAPPLE_CLIENT_ID=old\n','[]','old',parseEnv))});
test('detects an added unrelated environment value',async()=>{const io=fake();const capture=io.capture;let n=0;io.capture=async()=>{const s=await capture();if(++n===2)s.pm2.ADDED='unexpected';return s};await assert.rejects(transaction(io));assert.equal(io.getCurrent().id,'old')});
test('recovers a previously interrupted operation and does not reapply',async()=>{const io=fake();let recovered=false;io.readJournal=async()=>({before:io.baseline,next:prepare(io.baseline.source,io.baseline.dump,'old',io.parseEnv)});io.recover=async()=>{recovered=true};await assert.rejects(transaction(io));assert.equal(recovered,true);assert.equal(io.getCurrent().id,'old')});
test('leaves journal in place when recovery fails',async()=>{const io=fake('restart');io.recover=async()=>{throw Error('injected recovery failure')};await assert.rejects(transaction(io));assert.notEqual(io.getJournal(),null)});
test('syncs the journal directory after rename and does not roll back an uncertain transition',async()=>{
  const {durableRename}=require('./apple-oauth-runtime-transaction.cjs');
  const operations=[];
  const filesystem={renameSync:()=>operations.push('rename'),openSync:()=>{operations.push('open');return 7},fsyncSync:()=>operations.push('sync'),closeSync:()=>operations.push('close')};
  durableRename('/private/pending','/private/completed',filesystem);
  assert.deepEqual(operations,['rename','open','sync','close']);
  const io=fake();io.markCompleted=async()=>durableRename('/private/pending','/private/completed',{...filesystem,fsyncSync:()=>{throw Error('injected fsync failure')}});
  await assert.rejects(transaction(io),/durability uncertain/);
  assert.equal(io.getCurrent().id,TARGET);
  assert.equal(io.calls.includes('recover'),false);
});
test('failed PM2 command leaves the journal instead of racing an uncertain daemon',async()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {lockedCommand}=require('./apple-oauth-runtime-transaction.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-lock-fd-')),fd=fs.openSync(path.join(root,'lock'),'w');
  const io=fake();io.restart=async()=>lockedCommand(process.execPath,['-e','process.exit(7)'],{env:process.env},fd);
  try{await assert.rejects(transaction(io),/outcome uncertain/);assert.notEqual(io.getJournal(),null);assert.equal(io.calls.includes('recover'),false)}
  finally{fs.closeSync(fd);fs.rmSync(root,{recursive:true,force:true})}
});
test('manual job serializes with production and pins SSH before connecting',()=>{
  const fs=require('node:fs'),path=require('node:path');
  const workflow=fs.readFileSync(path.join(__dirname,'../.github/workflows/oauth-apple-runtime.yml'),'utf8');
  assert.match(workflow,/workflow_dispatch:/); assert.match(workflow,/group: production-deploy/);
  assert.match(workflow,/github\.ref == 'refs\/heads\/main'/); assert.match(workflow,/StrictHostKeyChecking=yes/);
  assert.match(workflow,/fingerprint.*SHA256:\+KJhms\/JRby5FCWLE6E51OR03rSaHA9NcOB4lIydQPE/);
  assert.ok(workflow.indexOf('fingerprint mismatch') < workflow.indexOf('StrictHostKeyChecking=yes'));
  assert.doesNotMatch(workflow,/DO_SSH_KNOWN_HOSTS|workflow_dispatch:\s*\n\s*inputs:/);
});

test('real private files and a fake process manager recover after restart failure',async()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {runtime}=require('./apple-oauth-runtime-transaction.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-apple-transaction-test-'));
  const envFile=path.join(root,'.env'),dumpFile=path.join(root,'dump.pm2'),procRoot=path.join(root,'proc'),journal=path.join(root,'journal');
  fs.mkdirSync(procRoot);const source='APPLE_CLIENT_ID=old\nSECRET=synthetic\n',dump=JSON.stringify([{name:'getprio-api',APPLE_CLIENT_ID:'old',env:{APPLE_CLIENT_ID:'old',SECRET:'synthetic'}}]);
  fs.writeFileSync(envFile,source,{mode:0o600});fs.writeFileSync(dumpFile,dump,{mode:0o600});
  let pid=100,env={APPLE_CLIENT_ID:'old',SECRET:'synthetic',HOME:'/root',PATH:'/usr/bin:/bin',PM2_HOME:'/root/.pm2',status:'online'},fail=true;
  function proc(){const d=path.join(procRoot,String(pid));fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'environ'),Object.entries(env).map(([k,v])=>`${k}=${v}`).join('\0'))}proc();
  const sha='a'.repeat(40);
  const command=async(file,args,opts={})=>{
    if(file==='/usr/bin/curl')return JSON.stringify({status:'ok',deploymentSha:sha});
    if(args[0]==='jlist')return JSON.stringify([{name:'getprio-api',pid,pm2_env:env}]);
    if(args[0]==='restart'){env={...env,...opts.env};pid++;proc();if(fail){fail=false;throw Error('simulated command timeout')}return ''}
    throw Error('unexpected command');
  };
  const io=runtime({root:journal,envFile,dumpFile,procRoot,owner:process.getuid(),group:process.getgid(),dotenv:{parse:parseEnv},expectedSha:sha,command,noSignals:true});
  try {
    await assert.rejects(transaction(io));
    assert.equal(fs.readFileSync(envFile,'utf8'),source);assert.equal(fs.readFileSync(dumpFile,'utf8'),dump);assert.equal(env.APPLE_CLIENT_ID,'old');assert.equal(env.SECRET,'synthetic');
    assert.equal(fs.existsSync(path.join(journal,'pending.json')),false);
    const recovered=fs.readdirSync(journal).filter(x=>x.startsWith('recovered-'));assert.equal(recovered.length,1);assert.equal(fs.statSync(path.join(journal,recovered[0])).mode&0o777,0o600);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('durable private journal restores a partially written environment on next run',async()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const {runtime}=require('./apple-oauth-runtime-transaction.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-apple-crash-test-')), envFile=path.join(root,'.env'),dumpFile=path.join(root,'dump'),procRoot=path.join(root,'proc'),journal=path.join(root,'journal');
  fs.mkdirSync(procRoot);fs.mkdirSync(path.join(procRoot,'100'));const source='APPLE_CLIENT_ID=old\nSECRET=synthetic\n',dump=JSON.stringify([{name:'getprio-api',APPLE_CLIENT_ID:'old',env:{APPLE_CLIENT_ID:'old',SECRET:'synthetic'}}]);
  fs.writeFileSync(envFile,source,{mode:0o600});fs.writeFileSync(dumpFile,dump,{mode:0o600});
  const env={APPLE_CLIENT_ID:'old',SECRET:'synthetic',HOME:'/root',PATH:'/usr/bin:/bin',PM2_HOME:'/root/.pm2',status:'online'};fs.writeFileSync(path.join(procRoot,'100/environ'),Object.entries(env).map(([k,v])=>`${k}=${v}`).join('\0'));
  const sha='a'.repeat(40), command=async(file,args)=>file==='/usr/bin/curl'?JSON.stringify({status:'ok',deploymentSha:sha}):args[0]==='jlist'?JSON.stringify([{name:'getprio-api',pid:100,pm2_env:env}]):Promise.reject(Error('unexpected restart'));
  const io=runtime({root:journal,envFile,dumpFile,procRoot,owner:process.getuid(),group:process.getgid(),dotenv:{parse:parseEnv},expectedSha:sha,command,noSignals:true});
  try {
    assert.equal(await io.readJournal(),null);const before=await io.capture(), next=prepare(before.source,before.dump,before.id,parseEnv);
    await io.journal(before,next);await io.writeEnv(next.sourceNext,before.sourceMeta);
    await assert.rejects(transaction(io),/previous interrupted transaction recovered/);
    assert.equal(fs.readFileSync(envFile,'utf8'),source);assert.equal(fs.readFileSync(dumpFile,'utf8'),dump);assert.equal(fs.existsSync(path.join(journal,'pending.json')),false);
  } finally {fs.rmSync(root,{recursive:true,force:true})}
});

test('stdin execution invokes guarded entrypoint without touching runtime when nonroot',()=>{
  const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
  const script=fs.readFileSync(path.join(__dirname,'apple-oauth-runtime-transaction.cjs'),'utf8');
  const result=spawnSync(process.execPath,['-'],{input:'process.getuid=()=>1234;\n'+script,encoding:'utf8'});
  assert.notEqual(result.status,0);assert.match(result.stderr,/requires root/);
});

test('preserves comments, CRLF and all non-target values during parsing',()=>{
  const dotenv=require('dotenv');const source='FIRST=before\r\nexport APPLE_CLIENT_ID="old"  # keep\r\nLAST=after\r\n';
  const dump=JSON.stringify([{name:'getprio-api',APPLE_CLIENT_ID:'old',env:{APPLE_CLIENT_ID:'old',SECRET:'synthetic'}}],null,2);
  const result=prepare(source,dump,'old',dotenv.parse);
  assert.equal(result.sourceNext,'FIRST=before\r\nexport APPLE_CLIENT_ID="'+TARGET+'"  # keep\r\nLAST=after\r\n');
  const parsed=JSON.parse(result.dumpNext);assert.equal(parsed[0].env.SECRET,'synthetic');
});

test('SIGTERM after first file install rolls back from the durable journal',()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-apple-signal-test-'));
  try {const result=spawnSync(process.execPath,[path.join(__dirname,'fixtures/apple-transaction-signal.cjs'),root],{encoding:'utf8',timeout:10000});assert.equal(result.status,0,result.stderr)} finally {fs.rmSync(root,{recursive:true,force:true})}
});

test('PM2 metadata exclusions never hide a same-named configured key',()=>{
  const {sameEnvironment}=require('./apple-oauth-runtime-transaction.cjs');
  assert.equal(sameEnvironment({node_version:'a'},{node_version:'b'},['node_version']),false);
});

test('rejects a non-Apple configured secret that differs in the actual process',async()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {runtime}=require('./apple-oauth-runtime-transaction.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-oauth-env-mismatch-'));
  const envFile=path.join(root,'.env'),dumpFile=path.join(root,'dump'),procRoot=path.join(root,'proc');
  fs.mkdirSync(path.join(procRoot,'100'),{recursive:true});
  fs.writeFileSync(envFile,'APPLE_CLIENT_ID=old\nGOOGLE_CLIENT_SECRET=expected\n',{mode:0o600});
  fs.writeFileSync(dumpFile,'[]',{mode:0o600});
  const env={APPLE_CLIENT_ID:'old',GOOGLE_CLIENT_SECRET:'expected',HOME:'/root',PATH:'/usr/bin:/bin',PM2_HOME:'/root/.pm2',status:'online'};
  fs.writeFileSync(path.join(procRoot,'100/environ'),'APPLE_CLIENT_ID=old\0GOOGLE_CLIENT_SECRET=different\0');
  const command=async()=>JSON.stringify([{name:'getprio-api',pid:100,pm2_env:env}]);
  const io=runtime({root:path.join(root,'journal'),envFile,dumpFile,procRoot,owner:process.getuid(),group:process.getgid(),dotenv:{parse:parseEnv},expectedSha:'a'.repeat(40),command,noSignals:true});
  try{await assert.rejects(io.capture(),/process environment mismatch/)}finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('production runtime refuses to start without an inherited host lock',()=>{
  const {runtime}=require('./apple-oauth-runtime-transaction.cjs');
  const previous=process.env.GETPRIO_RUNTIME_LOCK_FD;
  delete process.env.GETPRIO_RUNTIME_LOCK_FD;
  try{assert.throws(()=>runtime({dotenv:{parse:parseEnv},expectedSha:'a'.repeat(40)}),/runtime lock not held/)}
  finally{if(previous!==undefined)process.env.GETPRIO_RUNTIME_LOCK_FD=previous}
});

test('allows only a newly injected PM2_USAGE while preserving an existing or configured value',()=>{
  const {sameEnvironment}=require('./apple-oauth-runtime-transaction.cjs');
  assert.equal(sameEnvironment({SECRET:'synthetic'},{SECRET:'synthetic',PM2_USAGE:'CLI'}),true);
  assert.equal(sameEnvironment({SECRET:'synthetic'},{SECRET:'synthetic',PM2_USAGE:'unexpected'}),false);
  assert.equal(sameEnvironment({SECRET:'synthetic',PM2_USAGE:'original'},{SECRET:'synthetic',PM2_USAGE:'CLI'}),false);
  assert.equal(sameEnvironment({SECRET:'synthetic'},{SECRET:'synthetic',PM2_USAGE:'CLI'},['PM2_USAGE']),false);
  assert.equal(sameEnvironment({SECRET:'synthetic'},{SECRET:'changed',PM2_USAGE:'CLI'}),false);
  assert.equal(sameEnvironment({SECRET:'synthetic'},{SECRET:'synthetic',UNEXPECTED:'value'}),false);
});

test('rejects duplicate dotenv colon syntax instead of guessing',()=>{
  const dotenv=require('dotenv');const source='APPLE_CLIENT_ID: old\nAPPLE_CLIENT_ID=old\n';
  const dump=JSON.stringify([{name:'getprio-api',APPLE_CLIENT_ID:'old',env:{APPLE_CLIENT_ID:'old'}}]);
  assert.throws(()=>prepare(source,dump,'old',dotenv.parse));
});

test('SIGKILL leaves a durable journal that the next run safely restores',()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-apple-kill-test-')),fixture=path.join(__dirname,'fixtures/apple-transaction-crash.cjs');
  try {const killed=spawnSync(process.execPath,[fixture,root,'crash'],{encoding:'utf8',timeout:10000});assert.equal(killed.signal,'SIGKILL');assert.ok(fs.existsSync(path.join(root,'journal/pending.json')));const resumed=spawnSync(process.execPath,[fixture,root,'recover'],{encoding:'utf8',timeout:10000});assert.equal(resumed.status,0,resumed.stderr)} finally {fs.rmSync(root,{recursive:true,force:true})}
});

for(const target of ['journal','env','dump'])test(`SIGKILL before ${target} rename leaves only private staged data and next recovery cleans it`,()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-atomic-stage-'));
  const fixture=path.join(__dirname,'fixtures/apple-transaction-atomic-stage-kill.cjs');
  const stage=target==='journal'?path.join(root,'journal.getprio-apple-oauth-tmp'):root+'.getprio-apple-oauth-tmp';
  try {
    const killed=spawnSync(process.execPath,[fixture,root,'crash',target],{encoding:'utf8',timeout:10000});
    assert.equal(killed.signal,'SIGKILL');
    assert.equal(fs.statSync(stage).mode&0o777,0o700);
    assert.ok(fs.readdirSync(stage).length>0);
    const recovered=spawnSync(process.execPath,[fixture,root,'recover',target],{encoding:'utf8',timeout:10000});
    assert.equal(recovered.status,0,recovered.stderr);
    assert.equal(fs.existsSync(stage),false);
  } finally {fs.rmSync(root,{recursive:true,force:true});fs.rmSync(root+'.getprio-apple-oauth-tmp',{recursive:true,force:true})}
});

test('unexpected atomic staging contents block recovery without deletion',()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'getprio-atomic-stage-'));
  const fixture=path.join(__dirname,'fixtures/apple-transaction-atomic-stage-kill.cjs'),stage=root+'.getprio-apple-oauth-tmp';
  try {
    const killed=spawnSync(process.execPath,[fixture,root,'crash','env'],{encoding:'utf8',timeout:10000});assert.equal(killed.signal,'SIGKILL');
    const original=fs.readdirSync(stage);fs.writeFileSync(path.join(stage,'unknown'),'preserve',{mode:0o600});
    const recovered=spawnSync(process.execPath,[fixture,root,'recover','env'],{encoding:'utf8',timeout:10000});
    assert.notEqual(recovered.status,0);
    assert.deepEqual(new Set(fs.readdirSync(stage)),new Set([...original,'unknown']));
  } finally {fs.rmSync(root,{recursive:true,force:true});fs.rmSync(stage,{recursive:true,force:true})}
});

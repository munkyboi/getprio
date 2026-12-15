'use strict';
// Held fixed reference runtime. A trusted caller must authenticate the root,
// binary/library closure, namespace/cgroup, lock and marker; parent cgroup
// cleanup owns all subprocess termination. This module never clears a marker.
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const {createHash}=require('node:crypto');
const {createRequire}=require('node:module');
const identity=require('./sandbox-reference-pg-identity.cjs');
const BASE='/var/lib/getprio-reference';
const DATA=BASE+'/data';
const SOCKET=BASE+'/socket';
const PG='/usr/lib/postgresql/16/bin/';
const PORT=55433;
const ENV={PATH:'/usr/bin:/bin',HOME:'/nonexistent',LC_ALL:'C',TZ:'UTC'};
const HEX=/^[a-f0-9]{64}$/;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function bounded(action, timeoutMs) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Reference operation timed out')),timeoutMs);
    Promise.resolve().then(action).then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});
  });
}

function matchesRoot(expected) {
  const root=fs.statSync('/',{bigint:true});
  return expected && root.dev.toString()===expected.dev && root.ino.toString()===expected.ino && process.cwd()==='/';
}
function privateParent(uid,gid) {
  for (const path of ['/var','/var/lib']) {
    const entry=fs.lstatSync(path);
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.uid!==0 || (entry.mode & 0o022)!==0) throw new Error('Unsafe reference ancestor');
  }
  const entry=fs.lstatSync(BASE);
  if (!entry.isDirectory() || entry.isSymbolicLink() || entry.uid!==uid || entry.gid!==gid || (entry.mode & 0o777)!==0o700) throw new Error('Unsafe reference data parent');
  return `${entry.dev}:${entry.ino}`;
}
function newPrivate(path,uid,gid) {
  fs.mkdirSync(path,{mode:0o700});
  const entry=fs.lstatSync(path);
  if (!entry.isDirectory() || entry.isSymbolicLink() || entry.uid!==uid || entry.gid!==gid || (entry.mode & 0o777)!==0o700) throw new Error('Unsafe reference directory');
}
function runBinary(executable,args,timeoutMs=30000) {
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{env:ENV,stdio:['ignore','pipe','ignore'],shell:false}); let data=Buffer.alloc(0); let done=false;
    const timer=setTimeout(()=>finish(new Error('Reference command timed out')),timeoutMs);
    function finish(error) { if(done) { return; } done=true;clearTimeout(timer);child.unref();if(error)reject(error);else resolve(data.toString('utf8')); }
    child.on('error',finish);
    child.stdout.on('data',chunk=>{if(data.length+chunk.length>65536) { return finish(new Error('Reference command output too large')); }data=Buffer.concat([data,chunk]);});
    child.on('close',code=>finish(code===0?null:new Error('Reference command failed')));
  });
}
function controlId(output) {
  const matches=[...output.matchAll(/^Database system identifier:[ \t]*([1-9]\d*)[ \t]*$/gm)];
  if (matches.length!==1) throw new Error('Invalid reference control data');
  return matches[0][1];
}
function fixedClient(database) {
  const load=createRequire('/opt/getprio/package.json');
  if (load.resolve('pg')!=='/opt/getprio/node_modules/pg/lib/index.js') throw new Error('Invalid reference client');
  const {Client}=load('pg');
  return new Client({host:'127.0.0.1',port:PORT,user:'getprio_reference',database,ssl:false,
    connectionTimeoutMillis:1000,statement_timeout:10000,query_timeout:11000});
}
async function sqlIdentity(client,systemId) {
  const result=await client.query(`SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
    current_database() AS database_name,current_user AS role,session_user AS login,
    pg_catalog.host(inet_server_addr()) AS address,inet_server_port() AS port,pg_catalog.pg_is_in_recovery() AS replica`);
  const row=result?.rows?.length===1?result.rows[0]:null;
  if (!row || row.cluster_id!==systemId || row.database_name!=='postgres' || row.role!=='getprio_reference' ||
      row.login!=='getprio_reference' || row.address!=='127.0.0.1' || row.port!==PORT || row.replica!==false) throw new Error('Invalid reference database identity');
}
async function readyServer(server,uid,gid,deadline) {
  let started;
  while (Date.now()<deadline) {
    if (server.exitCode!==null || server.signalCode!==null || server.spawnError) throw new Error('Reference server exited');
    try {
      if (!started) started=identity.capturePostgres(server.pid,uid,gid);
      identity.verifyPostgres(server.pid,uid,gid,started);
      return started;
    } catch { await wait(100); }
  }
  throw new Error('Reference server not ready');
}
async function startReferencePostgres({operationId,uid,gid,rootIdentity,sandboxClusterFingerprint,productionClusterFingerprint,
  verifyBoundary,attest,run}={}) {
  let admin; let result; let failed=false;
  try {
    if (typeof operationId!=='string' || !HEX.test(operationId) || !Number.isSafeInteger(uid) || uid<=0 ||
        !Number.isSafeInteger(gid) || gid<=0 || process.getuid()!==uid || process.getgid()!==gid ||
        typeof sandboxClusterFingerprint!=='string' || !HEX.test(sandboxClusterFingerprint) ||
        typeof productionClusterFingerprint!=='string' || !HEX.test(productionClusterFingerprint) ||
        typeof verifyBoundary!=='function' || typeof attest!=='function' || typeof run!=='function') throw new Error('Invalid reference request');
    const parent=privateParent(uid,gid);
    const boundary=async()=>matchesRoot(rootIdentity) && privateParent(uid,gid)===parent && await bounded(verifyBoundary,3000)===true;
    if (!await boundary() || !identity.noReferenceListener()) throw new Error('Reference boundary unavailable');
    newPrivate(DATA,uid,gid); if (!await boundary()) throw new Error('Reference boundary changed');
    newPrivate(SOCKET,uid,gid); if (!await boundary()) throw new Error('Reference boundary changed');
    await runBinary(PG+'initdb',['-D',DATA,'-U','getprio_reference','--auth-local=trust','--auth-host=trust','--no-instructions','--no-locale']);
    if (!await boundary()) throw new Error('Reference boundary changed');
    const systemId=controlId(await runBinary(PG+'pg_controldata',[DATA]));
    const referenceClusterFingerprint=createHash('sha256').update(systemId).digest('hex');
    if (referenceClusterFingerprint===sandboxClusterFingerprint || referenceClusterFingerprint===productionClusterFingerprint ||
        !await boundary() || !identity.noReferenceListener()) throw new Error('Invalid reference cluster');
    const server=spawn(PG+'postgres',['-D',DATA,'-h','127.0.0.1','-p',String(PORT),'-k',SOCKET],{env:ENV,stdio:'ignore',shell:false});
    server.on('error',error=>{server.spawnError=error;}); server.unref();
    const startTime=await readyServer(server,uid,gid,Date.now()+15000);
    if (!await boundary()) throw new Error('Reference boundary changed');
    admin=fixedClient('postgres'); await admin.connect(); await sqlIdentity(admin,systemId);
    identity.verifyPostgres(server.pid,uid,gid,startTime);
    if (!await boundary() || await bounded(()=>attest({operationId,pid:server.pid,startTime}),10000)!==true) throw new Error('Reference server unverified');
    identity.verifyPostgres(server.pid,uid,gid,startTime); await sqlIdentity(admin,systemId);
    if (!await boundary()) throw new Error('Reference boundary changed');
    const guard=async()=>{if(!await boundary()) { throw new Error('Reference boundary changed'); } identity.verifyPostgres(server.pid,uid,gid,startTime);};
    const guarded=client=>({
      query:async(...args)=>{await guard();const value=await client.query(...args);await guard();return value;},
      end:()=>bounded(()=>client.end(),3000)
    });
    const connectTarget=async name=>{
      if(name!=='getprio_sandbox') { throw new Error('Invalid reference target'); }
      await guard();const client=fixedClient(name);
      try { await client.connect();await guard();return guarded(client); }
      catch(error) { try { await bounded(()=>client.end(),3000); } catch {} throw error; }
    };
    result=await bounded(()=>run({admin:guarded(admin),connectTarget,referenceClusterFingerprint}),90000);
    identity.verifyPostgres(server.pid,uid,gid,startTime); await sqlIdentity(admin,systemId);
    if (!await boundary()) throw new Error('Reference boundary changed');
  } catch { failed=true; }
  finally { if(admin) { try { await bounded(()=>admin.end(),3000); } catch { failed=true; } } }
  if (failed) throw new Error('Sandbox reference PostgreSQL unavailable; retain pending state.');
  return result;
}
if (require.main===module) { process.stderr.write('Sandbox reference PostgreSQL is held until its authenticated caller is installed.\n'); process.exitCode=1; }
module.exports={startReferencePostgres,controlId};

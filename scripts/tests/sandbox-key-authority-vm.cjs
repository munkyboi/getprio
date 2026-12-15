'use strict';
// Synthetic guest-only PG identity rehearsal; protected file access is simulated.
const fs = require('node:fs');
const { Client } = require('pg');
const path = require('node:path');
async function main() {
  const admin = new Client({ host:'127.0.0.1', port:55432, user:'postgres', database:'postgres' });
  await admin.connect();
  await admin.query('CREATE ROLE synthetic_key LOGIN');
  await admin.query('CREATE ROLE synthetic_super LOGIN SUPERUSER');
  const identity = (await admin.query("SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster, (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db, (SELECT oid::text FROM pg_roles WHERE rolname='synthetic_key') AS role")).rows[0];
  const basePath = require.resolve(path.join(process.argv[2], 'sandboxBaseline.js'));
  require.cache[basePath] = { id:basePath, filename:basePath, loaded:true, exports:{ loadSandboxBaseline:()=>({productionClusterId:identity.cluster, productionDatabaseId:identity.db, issuedAt:Date.now()-1000, expiresAt:Date.now()+120000}) } };
  const { createAuthorityBaseline } = require(path.join(process.argv[2], 'sandboxAuthorityBaseline.js'));
  const { loadSandboxAccountBaseline:load, verifySandboxAccountConnection:verify } = createAuthorityBaseline('/synthetic/key-role.json','Synthetic');
  const release='a'.repeat(40), now=Date.now();
  const raw=JSON.stringify({version:1,release,roleId:identity.role,issuedAt:now-500,expiresAt:now+60000});
  const stat=()=>({uid:0,mode:0o600,nlink:1,size:raw.length,dev:1,ino:2,mtimeMs:1,ctimeMs:1,isFile:()=>true,isSymbolicLink:()=>false});
  const old={}; for (const [name,fn] of Object.entries({lstatSync:stat,fstatSync:stat,openSync:()=>99,readFileSync:()=>raw,closeSync:()=>{}})) { old[name]=fs[name];fs[name]=fn; }
  const baseline=load(release); for (const [name,fn] of Object.entries(old)) fs[name]=fn;
  const direct=new Client({host:'127.0.0.1',port:55432,user:'synthetic_key',database:'postgres'});
  const switched=new Client({host:'127.0.0.1',port:55432,user:'synthetic_super',database:'postgres'});
  await direct.connect(); await switched.connect();
  try {
    if (await verify(direct,baseline)!==true) throw Error('direct login rejected');
    await switched.query('SET ROLE synthetic_key');
    let rejected=false; try { await verify(switched,baseline); } catch { rejected=true; }
    if (!rejected) throw Error('switched role accepted');
    console.log('PASS: direct synthetic role accepted and switched role rejected.');
  } finally { await direct.end(); await switched.end(); await admin.end(); }
}
main().catch(()=>{ console.error('Synthetic authority test failed.'); process.exitCode=1; });

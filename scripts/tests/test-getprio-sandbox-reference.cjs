'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {buildSandboxReference}=require('../getprio-sandbox-reference.cjs');
const hash=value=>createHash('sha256').update(value).digest('hex');
function fixture() {
  const events=[]; let changed=false;
  const admin={query:async sql=>{
    events.push(sql);
    if(sql.includes('pg_control_system()'))return {rows:[{cluster_id:changed?'44':'33',database_id:'22',database_name:'postgres',replica:false}]};
    if(sql.includes('rolname,oid'))return {rows:[{rolname:'getprio_sandbox_runtime',id:'55',rolcanlogin:false,rolinherit:false,
      rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false,memberships:false}]};
    if(sql.includes("r.rolname='getprio_sandbox_login'"))return {rows:[{id:'66',rolcanlogin:true,rolinherit:true,runtime_member:true,extra_membership:false,
      rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false}]};
    return {rows:[]};
  }};
  const target={query:async sql=>{
    if(sql.includes('pg_control_system()'))return {rows:[{cluster_id:'33',database_id:'77',database_name:'getprio_sandbox',replica:false}]};
    if(sql.includes("server_version_num"))return {rows:[{version:'160000'}]};
    if(sql.includes('pg_extension'))return {rows:[{name:'btree_gist',version:'1.7',schema:'public'},{name:'plpgsql',version:'1.0',schema:'pg_catalog'}]};
    return {rows:[]};
  },end:async()=>events.push('closed')};
  const options={admin,connectTarget:async()=>target,persistMarker:async()=>true,verifyBoundary:async()=>true,release:'a'.repeat(40),sourceDigest:'b'.repeat(64),
    referenceClusterFingerprint:hash('33'),sandboxClusterFingerprint:hash('44'),productionClusterFingerprint:hash('55'),
    libraryHashes:{btree_gist:'c'.repeat(64),plpgsql:'d'.repeat(64)},
    provision:async input=>{events.push('provision');assert.equal(await input.persistMarker(),true);},measure:async()=> 'e'.repeat(64)};
  return {options,events,change:()=>{changed=true;}};
}
test('builds version-bound evidence without authorizing clearance',async()=>{
  const {options,events}=fixture();const result=await buildSandboxReference(options);
  assert.equal(result.schemaHash,'e'.repeat(64));assert.equal(result.safeToClear,false);
  assert.equal(result.pendingReview,true);assert.equal(result.serverVersion,'160000');assert.equal(events.at(-1),'closed');
});
test('rejects a reference cluster matching sandbox before any write',async()=>{
  const {options,events}=fixture();options.referenceClusterFingerprint=options.sandboxClusterFingerprint;
  await assert.rejects(buildSandboxReference(options),/retain reference state/);assert.deepEqual(events,[]);
});
test('rejects changed cluster identity before creating login',async()=>{
  const {options,events,change}=fixture();options.provision=async input=>{events.push('provision');await input.persistMarker();change();};
  await assert.rejects(buildSandboxReference(options),/retain reference state/);
  assert.ok(!events.some(event=>event.startsWith('CREATE ROLE')));
});
test('rejects a lost boundary and an unpersisted marker',async()=>{
  const first=fixture();first.options.verifyBoundary=async()=>false;
  await assert.rejects(buildSandboxReference(first.options),/retain reference state/);assert.deepEqual(first.events,[]);
  const second=fixture();second.options.provision=async()=>{};
  await assert.rejects(buildSandboxReference(second.options),/retain reference state/);
  assert.ok(!second.events.some(event=>event.startsWith('CREATE ROLE')));
});
test('rejects unexpected login membership before measuring',async()=>{
  const {options}=fixture();const original=options.admin.query;
  options.admin.query=async(sql,...args)=>{
    const result=await original(sql,...args);
    if(sql.includes("r.rolname='getprio_sandbox_login'"))result.rows[0].extra_membership=true;
    return result;
  };
  let measured=false;options.measure=async()=>{measured=true;return 'e'.repeat(64);};
  await assert.rejects(buildSandboxReference(options),/retain reference state/);assert.equal(measured,false);
});
test('rejects unexpected runtime membership before creating login',async()=>{
  const {options,events}=fixture();const original=options.admin.query;
  options.admin.query=async(sql,...args)=>{
    const result=await original(sql,...args);
    if(sql.includes('rolname,oid'))result.rows[0].memberships=true;
    return result;
  };
  await assert.rejects(buildSandboxReference(options),/retain reference state/);
  assert.ok(!events.some(event=>event.startsWith('CREATE ROLE')));
});
test('rechecks the boundary before each provisioning query',async()=>{
  const {options,events}=fixture();let held=true;options.verifyBoundary=async()=>held;
  options.provision=async input=>{await input.persistMarker();held=false;await input.admin.query('CREATE ROLE unsafe');};
  await assert.rejects(buildSandboxReference(options),/retain reference state/);
  assert.ok(!events.includes('CREATE ROLE unsafe'));
});

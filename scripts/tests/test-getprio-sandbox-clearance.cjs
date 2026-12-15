'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const recovery=require('../getprio-sandbox-recovery.cjs');
recovery.verifySandboxRecovery=async()=>({identityAndSchemaInvariantsVerified:true,tableAclVerified:true,safeToClear:false});
const {verifySandboxClearance}=require('../getprio-sandbox-clearance.cjs');
function fixture() {
  const state={extensions:[{name:'btree_gist',schema:'public'},{name:'plpgsql',schema:'pg_catalog'}],
    routines:[{extension:'btree_gist',schema:'public',name:'gbt_test',definer:false,language:'c',library:'$libdir/btree_gist',owner:'10'}],
    login:{login:true,inherit:true,elevated:false,memberships:['20']},granted:false,
    other:[],surfaces:{create_schema:false,foreign_server:false,large_object:false}};
  const admin={query:async()=>({rows:[{admin:'10'}]})};
  const target={query:async sql=>{
    if (sql.includes('pg_extension e JOIN pg_catalog.pg_depend')) return {rows:state.routines};
    if (sql.includes('pg_extension e')) return {rows:state.extensions};
    if (sql.includes('array_agg')) return {rows:[state.login]};
    if (sql.includes('p.prorettype')) return {rows:state.other};
    if (sql.includes('AS create_schema')) return {rows:[state.surfaces]};
    return {rows:[{granted:state.granted}]};
  }};
  return {state,input:{admin,production:{},target,receipt:{runtimeId:'20',ownerId:'40'},loginRoleId:'30'}};
}
test('accepts only the expected restricted role and extension surface',async()=>{
  const f=fixture(); assert.deepEqual(await verifySandboxClearance(f.input),{recoveryVerified:true,extensionSurfaceVerified:true,safeToClear:false});
});
test('rejects unexpected extensions, executable routines and direct or elevated grants',async()=>{
  for (const change of [f=>f.state.extensions.push({name:'unsafe',schema:'public'}),
    f=>{f.state.routines[0].definer=true;}, f=>{f.state.routines[0].library='/untrusted/unsafe';},
    f=>{f.state.login.memberships=['20','21'];}, f=>{f.state.login.elevated=true;}, f=>{f.state.granted=true;},
    f=>{f.state.other.push({schema:'public',definer:true,language:'plpgsql',is_trigger:true,owner:'10'});},
    f=>{f.state.surfaces.foreign_server=true;}]) {
    const f=fixture();change(f);await assert.rejects(verifySandboxClearance(f.input),/preserve pending/);
  }
});

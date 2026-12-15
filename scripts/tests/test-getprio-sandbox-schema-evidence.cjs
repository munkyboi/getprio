'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {measureSandboxSchema}=require('../getprio-sandbox-schema-evidence.cjs');
test('hashes repeatable runtime-reachable schema without returning definitions',async()=>{
  let calls=0;const client={query:async(sql)=>sql.startsWith('SELECT current_setting') ? {rows:[{search_path:'pg_catalog, public',version:'180000'}]} : ({rows:[{definition:'synthetic',index:++calls%8}]})};
  const result=await measureSandboxSchema({client,runtimeId:'12',loginRoleId:'13'});
  assert.match(result,/^[a-f0-9]{64}$/);assert.equal(calls,16);assert.equal(result.includes('synthetic'),false);
});
test('rejects changed observations, bad identities and oversized result sets',async()=>{
  let calls=0;const changing={query:async(sql)=>sql.startsWith('SELECT current_setting') ? {rows:[{search_path:'pg_catalog, public',version:'180000'}]} : ({rows:[{value:++calls}]})};
  await assert.rejects(measureSandboxSchema({client:changing,runtimeId:'12',loginRoleId:'13'}),/unavailable/);
  await assert.rejects(measureSandboxSchema({client:changing,runtimeId:'0',loginRoleId:'13'}),/unavailable/);
  const huge={query:async(sql)=>sql.startsWith('SELECT current_setting') ? {rows:[{search_path:'pg_catalog, public',version:'180000'}]} : ({rows:new Array(20001).fill({})})};
  await assert.rejects(measureSandboxSchema({client:huge,runtimeId:'12',loginRoleId:'13'}),/unavailable/);
});

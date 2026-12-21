"use strict";
const test = require('node:test'); const assert = require('node:assert/strict'); const bcrypt = require('bcryptjs');
const { createSandboxPasswordAuthority } = require('../src/services/sandboxPasswordAuthority');
const projectId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', identifier='sb_abcdefgh';
const password='synthetic-password-123', hash=bcrypt.hashSync(password,4);
const row={project_id:projectId,user_id:'12',password_hash:hash,is_sandbox_test_account:true,unexpired:true,unlocked:true,project_active:true,developer_active:true};
const input={projectId,identifier,password};
test('verifies synthetic password and returns scoped identity only', async()=>{
  let calls=0; const auth=createSandboxPasswordAuthority({query:async(sql,params)=>{calls++; assert.deepEqual(params,[projectId,identifier]); assert.ok(sql.includes('$1::uuid')); return {rows:[row]};}});
  assert.deepEqual(await auth(input),{projectId,userId:'12'}); assert.equal(calls,2);
  assert.deepEqual(await auth({...input,projectId:projectId.toUpperCase(),identifier:'  SB_ABCDEFGH  '}),{projectId,userId:'12'});
  assert.equal(await auth({...input,password:'wrong'}),null);
});
test('refuses wrong tenant, ambiguous, inactive, expired and locked accounts', async()=>{
  for (const result of [[{...row,project_id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'}],[row,row], [{...row,unexpired:false}], [{...row,unlocked:false}], [{...row,project_active:false}], [{...row,developer_active:false}], [{...row,password_hash:hash.slice(0,4)+'31'+hash.slice(6)}], []]) {
    const auth=createSandboxPasswordAuthority({query:async()=>({rows:result}),compare:async()=>true}); assert.equal(await auth(input),null);
  }
});
test('reset or revocation during verification refuses the identity', async()=>{
  for (const change of [{password_hash:bcrypt.hashSync('new',4)},{unexpired:false},{project_active:false}]) {
    let calls=0; const auth=createSandboxPasswordAuthority({query:async()=>({rows:[calls++ ? {...row,...change}:row]}),compare:async()=>true});
    assert.equal(await auth(input),null);
  }
});
test('timeout is generic and retains capacity until outstanding work settles', async()=>{
  let done; const blocked=new Promise(resolve=>{done=resolve;});
  const auth=createSandboxPasswordAuthority({query:()=>blocked, timeoutMs:100});
  await assert.rejects(auth(input),{message:'Sandbox authentication unavailable.'});
  await assert.rejects(auth(input),{message:'Sandbox authentication unavailable.'});
  done({rows:[]}); await new Promise(resolve=>setTimeout(resolve,5));
});
test('database and bcrypt errors are generic', async()=>{
  const auth=createSandboxPasswordAuthority({query:async()=>{throw Error('private');}});
  await assert.rejects(auth(input),{message:'Sandbox authentication unavailable.'});
});

test('rejects passwords beyond bcrypt 72-byte boundary including multibyte input', async()=>{
  let calls=0; const auth=createSandboxPasswordAuthority({query:async()=>{calls++; return {rows:[row]};},compare:async()=>true});
  assert.equal(await auth({...input,password:'x'.repeat(72)+'suffix'}),null);
  assert.equal(await auth({...input,password:'é'.repeat(37)}),null);
  assert.equal(calls,0);
  assert.deepEqual(await auth({...input,password:'é'.repeat(36)}),{projectId,userId:'12'});
});

test('missing accounts use a generated reusable dummy hash', async()=>{
  const seen=[]; const auth=createSandboxPasswordAuthority({query:async()=>({rows:[]}),compare:async(_password,value)=>{seen.push(value);return false;}});
  assert.equal(await auth(input),null); assert.equal(await auth(input),null);
  assert.match(seen[0],/^\$2[ab]\$10\$/); assert.equal(seen[0],seen[1]);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { capture, captureInMemory, privatePipeOutput } = require('../sandbox-live-readonly-capture.cjs');
const fp = (a,b) => createHash('sha256').update(`${a}:${b}`).digest('hex');
function fixture() {
  const identity = { clusterId:'1', databaseId:'2', roleId:'3' };
  const values = { DATABASE_URL:'postgres://fixture', JWT_SECRET:'synthetic-jwt', DEVELOPER_API_KEY_PEPPER:'synthetic-pepper' };
  const sent = [];
  return { sent, values, input: { boundary: async () => true, snapshot: async () => 'pid-and-source',
    environment: async () => ({...values}), baseline: async () => ({...identity}), measure: async () => ({...identity}),
    output: async value => sent.push(value), expectedDatabase:fp('1','2'), expectedRole:fp('1','3') } };
}
test('captures only after stable boundary, environment and authenticated database identity', async () => {
  const f=fixture(); assert.equal(await capture(f.input), true); assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].developerKeyPepper,'synthetic-pepper'); assert.deepEqual(f.sent[0].databaseIdentity,{clusterId:'1',databaseId:'2',roleId:'3'});
});
test('supports the legacy pepper fallback without exposing unrelated environment fields', async () => {
  const f=fixture(); delete f.values.DEVELOPER_API_KEY_PEPPER; f.values.UNRELATED='do-not-forward'; await capture(f.input);
  assert.equal(f.sent[0].developerKeyPepper,'synthetic-jwt'); assert.equal(Object.hasOwn(f.sent[0],'UNRELATED'),false);
});
test('refuses changed boundary, process, environment or database before output', async () => {
  for (const change of [
    f => { let n=0; f.input.boundary=async()=>++n===1; },
    f => { let n=0; f.input.snapshot=async()=>String(++n); },
    f => { let n=0; f.input.environment=async()=>({...f.values,JWT_SECRET:String(++n)}); },
    f => { f.input.measure=async()=>({clusterId:'1',databaseId:'2',roleId:'4'}); },
    f => { f.input.measure=async()=>({clusterId:'1',databaseId:'2',roleId:'3',extra:'4'}); },
    f => { f.input.baseline=async()=>({clusterId:'1',databaseId:'2'}); },
    f => { f.input.expectedRole=fp('1','4'); },
  ]) { const f=fixture(); change(f); await assert.rejects(capture(f.input),/Capture unavailable/); assert.equal(f.sent.length,0); }
});
test('sanitizes dependency failure and refuses stdout as private output', async () => {
  const f=fixture(); f.input.environment=async()=>{throw new Error('sensitive synthetic detail');};
  await assert.rejects(capture(f.input), error => error.message==='Capture unavailable');
  assert.throws(()=>privatePipeOutput(1),/Private pipe required/);
});

test('fails closed if boundary changes during tentative output', async () => {
  const f=fixture(); let checks=0; f.input.boundary=async()=>++checks<3;
  await assert.rejects(capture(f.input),/Capture unavailable/);
  assert.equal(f.sent.length,1); // Caller must discard these tentative bytes.
});

test('in-memory capture releases the value only after final boundary checks', async () => {
  const f = fixture(); delete f.input.output;
  const result = await captureInMemory(f.input);
  assert.equal(result.developerKeyPepper, 'synthetic-pepper');
  assert.equal(f.sent.length, 0);
  let checks = 0;
  f.input.boundary = async () => ++checks < 3;
  await assert.rejects(captureInMemory(f.input), /Capture unavailable/);
  assert.equal(f.sent.length, 0);
  await assert.rejects(captureInMemory({...f.input, output: async value => f.sent.push(value)}), /Capture unavailable/);
  assert.equal(f.sent.length, 0);
});

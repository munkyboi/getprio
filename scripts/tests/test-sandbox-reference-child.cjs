'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { handleFrame } = require('../sandbox-reference-child.cjs');
const operationId = 'a'.repeat(64);
const digest = value => createHash('sha256').update(value).digest('hex');
function fixture() {
  const request = { release:'b'.repeat(40), sourceDigest:'c'.repeat(64),
    sandboxClusterFingerprint:digest('2'), productionClusterFingerprint:digest('3'),
    libraryHashes:{btree_gist:'d'.repeat(64),plpgsql:'e'.repeat(64)} };
  const state = { writes:0, queries:0, boundary:true };
  const admin = { query:async () => { state.queries++; return {rows:[{cluster_id:'1',database_id:'7',database_name:'postgres',replica:false}]}; } };
  const options = { operationId, admin, connectTarget:async()=>{}, persistMarker:async()=>true,
    verifyBoundary:async()=>state.boundary, build:async args=>{state.writes++; assert.equal(args.referenceClusterFingerprint,digest('1'));
      return {safeToClear:false,pendingReview:true};} };
  return { request, state, options, bytes:()=>Buffer.from(JSON.stringify({operationId,request})) };
}
test('binds a synthetic request to the reference cluster and keeps clearance held', async()=>{
  const f=fixture(); const response=JSON.parse(await handleFrame(f.bytes(),f.options));
  assert.equal(response.operationId,operationId); assert.equal(response.result.safeToClear,false);
  assert.equal(f.state.writes,1); assert.equal(f.state.queries,2);
});
test('rejects nonce, unknown input, duplicate keys and cluster collisions before builder writes', async()=>{
  for (const mode of ['nonce','unknown','duplicate','collision']) {
    const f=fixture(); let bytes=f.bytes();
    if (mode==='nonce') f.options.operationId='f'.repeat(64);
    if (mode==='unknown') { f.request.endpoint='127.0.0.1'; bytes=f.bytes(); }
    if (mode==='duplicate') bytes=Buffer.from(f.bytes().toString().replace('"operationId":','"operationId":"'+operationId+'","operationId":'));
    if (mode==='collision') { f.request.sandboxClusterFingerprint=digest('1'); bytes=f.bytes(); }
    await assert.rejects(handleFrame(bytes,f.options),/retain pending/); assert.equal(f.state.writes,0);
  }
});
test('rejects boundary loss and changed cluster after the builder', async()=>{
  const f=fixture(); f.options.build=async()=>{f.state.boundary=false;return {safeToClear:false,pendingReview:true};};
  await assert.rejects(handleFrame(f.bytes(),f.options),/retain pending/);
  const g=fixture(); g.options.admin.query=async()=>({rows:[{cluster_id:++g.state.queries===1?'1':'4',database_id:'7',database_name:'postgres',replica:false}]});
  await assert.rejects(handleFrame(g.bytes(),g.options),/retain pending/);
});

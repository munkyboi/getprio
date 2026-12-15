'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createHash } = require('node:crypto');
const { serveSocket } = require('../sandbox-reference-socket.cjs');

async function pair() {
  const server = net.createServer({allowHalfOpen:true});
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const incoming = new Promise(resolve => server.once('connection', resolve));
  const client = net.connect(server.address().port, '127.0.0.1');
  client.on('error', () => {});
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  const socket = await incoming;
  return { client, socket, close:() => { client.destroy(); socket.destroy(); server.close(); } };
}
function frame(bytes) { const prefix = Buffer.alloc(4); prefix.writeUInt32BE(bytes.length); return Buffer.concat([prefix, bytes]); }
function readReply(client) {
  return new Promise((resolve, reject) => { const chunks=[]; client.on('data', chunk => chunks.push(chunk)); client.once('end', () => resolve(Buffer.concat(chunks))); client.once('error', reject); });
}
test('accepts a fragmented request and returns exactly one framed response', async()=>{
  const p = await pair();
  try {
    const done = serveSocket(p.socket, { operationId:'a'.repeat(64), dependencies:{verifyBoundary:async()=>true},
      handle:async (bytes, options)=>{ assert.equal(bytes.toString(),'request'); assert.equal(options.operationId,'a'.repeat(64)); return Buffer.from('reply'); } });
    const reply = readReply(p.client); const input = frame(Buffer.from('request'));
    for (const byte of input) p.client.write(Buffer.from([byte]));
    p.client.end();
    assert.deepEqual(await reply, frame(Buffer.from('reply'))); await done;
  } finally { p.close(); }
});
test('passes the real adapter a canonical operation-bound request', async()=>{
  const p = await pair();
  try {
    const operationId='a'.repeat(64); const digest=x=>createHash('sha256').update(x).digest('hex');
    const request={release:'b'.repeat(40),sourceDigest:'c'.repeat(64),sandboxClusterFingerprint:digest('2'),
      productionClusterFingerprint:digest('3'),libraryHashes:{btree_gist:'d'.repeat(64),plpgsql:'e'.repeat(64)}};
    const dependencies={verifyBoundary:async()=>true,admin:{query:async()=>({rows:[{cluster_id:'1',database_id:'7',database_name:'postgres',replica:false}]})},
      connectTarget:async()=>{},persistMarker:async()=>true,build:async()=>({safeToClear:false,pendingReview:true})};
    const done=serveSocket(p.socket,{operationId,dependencies}); const reply=readReply(p.client);
    p.client.end(frame(Buffer.from(JSON.stringify({operationId,request}))));
    const bytes=await reply; assert.equal(bytes.readUInt32BE(),bytes.length-4);
    const result=JSON.parse(bytes.subarray(4)); assert.equal(result.operationId,operationId); assert.equal(result.result.safeToClear,false);
    await done;
  } finally { p.close(); }
});
test('rejects trailing data before EOF without invoking the handler', async()=>{
  const p = await pair();
  try {
    let called=false;
    const done = serveSocket(p.socket, { operationId:'a'.repeat(64), dependencies:{verifyBoundary:async()=>true},
      handle:async()=>{called=true; return Buffer.from('reply');} });
    p.client.write(frame(Buffer.from('request')));
    p.client.end(Buffer.from('extra'));
    await assert.rejects(done,/retain pending/); assert.equal(called,false);
  } finally { p.close(); }
});
test('fails on timeout during handler and on peer disconnect', async()=>{
  for (const disconnect of [false,true]) {
    const p = await pair();
    try {
      let release; let started; const entered=new Promise(resolve=>{started=resolve;});
      const blocked=new Promise(resolve=>{release=resolve;});
      const done=serveSocket(p.socket,{operationId:'a'.repeat(64),dependencies:{verifyBoundary:async()=>true},timeoutMs:100,
        handle:async()=>{started();await blocked;return Buffer.from('reply');}});
      p.client.end(frame(Buffer.from('request'))); await entered;
      if (disconnect) p.client.destroy();
      await assert.rejects(done,/retain pending/); release();
    } finally { p.close(); }
  }
});
test('rejects a lost boundary before returning a response', async()=>{
  const p = await pair();
  try {
    const done=serveSocket(p.socket,{operationId:'a'.repeat(64),dependencies:{verifyBoundary:async()=>false},
      handle:async(bytes,options)=>{ if (!await options.verifyBoundary()) { throw new Error('boundary'); } return Buffer.from('reply'); }});
    p.client.end(frame(Buffer.from('request')));
    await assert.rejects(done,/retain pending/);
  } finally { p.close(); }
});
test('rejects oversized requests and times out silent peers', async()=>{
  for (const oversize of [true,false]) {
    const p = await pair();
    try {
      const done = serveSocket(p.socket, { operationId:'a'.repeat(64), dependencies:{verifyBoundary:async()=>true}, timeoutMs:50 });
      if (oversize) { const header=Buffer.alloc(4); header.writeUInt32BE(65537); p.client.write(header); }
      await assert.rejects(done,/retain pending/);
    } finally { p.close(); }
  }
});

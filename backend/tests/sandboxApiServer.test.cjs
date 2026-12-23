"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const { startSandboxApi, readSandboxRelease } = require('../src/sandboxApiServer');
const path = require('node:path');
test('release lookup trusts only the sandbox checkout for this Git invocation', () => {
  const checkout = path.resolve(__dirname, '../..');
  const result = readSandboxRelease((program, args, options) => {
    assert.equal(program, '/usr/bin/git');
    assert.deepEqual(args, ['-c', `safe.directory=${checkout}`, '-C', checkout, 'rev-parse', '--verify', 'HEAD']);
    assert.equal(options.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(options.env.HOME, '/nonexistent');
    return 'a'.repeat(40) + '\n';
  });
  assert.equal(result, 'a'.repeat(40));
});
const env = { NODE_ENV:'production', API_ENVIRONMENT:'sandbox', SANDBOX_ISOLATED_RUNTIME:'true',
  DEVELOPER_WEBHOOK_DISPATCH_ENABLED:'false', DATABASE_URL:'postgres://fixture@127.0.0.1/synthetic' };
function fixture() {
  const calls = []; let closed = 0;
  const server = { once() {}, close(cb) { calls.push('server-close'); cb(); } };
  const express = () => ({ use(...args) { calls.push(args); }, listen(port, host, cb) {
    calls.push([port, host]); queueMicrotask(cb); return server;
  } });
  express.json = () => 'json';
  const runtime = { router:'sandbox-router', async close() { closed++; calls.push('pool-close'); } };
  const args = { environment:env, uid:501, release:'a'.repeat(40), Pool:class {}, Client:class {}, express,
    prepare: async () => runtime, createCors: () => "cors" };
  return { args, calls, closed:() => closed };
}
test('binds sandbox router only to loopback and closes its runtime', async () => {
  const f = fixture(); const running = await startSandboxApi(f.args);
  assert.ok(f.calls.some((v) => Array.isArray(v) && v[0] === '/v1' && v[1] === 'sandbox-router'));
  assert.ok(f.calls.some((v) => Array.isArray(v) && v[0] === 5051 && v[1] === '127.0.0.1'));
  await running.close(); assert.deepEqual(f.calls.slice(-2), ['server-close', 'pool-close']); assert.equal(f.closed(), 1);
});
test('refuses privileged, production and unsafe TLS configuration before preparation', async () => {
  for (const changes of [{ uid:0 }, { environment:{...env, API_ENVIRONMENT:'production'} },
    { environment:{...env, DATABASE_URL:'postgres://fixture@db.example/synthetic?sslmode=disable'} }]) {
    const f = fixture(); let prepared = false; f.args.prepare = async () => { prepared = true; throw new Error('private'); };
    await assert.rejects(startSandboxApi({...f.args, ...changes}), { message:'Sandbox API could not start safely.' });
    assert.equal(prepared, false);
  }
});
test('startup failure is sanitized and closes prepared runtime', async () => {
  const f = fixture(); f.args.express = () => { throw new Error('private'); };
  await assert.rejects(startSandboxApi(f.args), { message:'Sandbox API could not start safely.' }); assert.equal(f.closed(), 1);
});

test('bounded shutdown still closes pool if HTTP shutdown fails', async () => {
  const f = fixture();
  const server = { once() {}, close(cb) { cb(new Error('private')); }, closeAllConnections() { f.calls.push('connections-close'); } };
  f.args.express = () => ({ use() {}, listen(_port, _host, cb) { queueMicrotask(cb); return server; } });
  f.args.express.json = () => 'json';
  const running = await startSandboxApi(f.args);
  await assert.rejects(running.close(), { message:'Sandbox API shutdown failed.' });
  assert.deepEqual(f.calls.slice(-2), ['connections-close', 'pool-close']);
});
test('startup cleanup timeout remains generic', async () => {
  const f = fixture(); f.args.express = () => { throw new Error('private'); };
  f.args.prepare = async () => ({ router:'fixture', close:() => new Promise(() => {}) });
  await assert.rejects(startSandboxApi(f.args), { message:'Sandbox API could not start safely.' });
});

test('stalled HTTP shutdown times out and still closes pool', async () => {
  const f = fixture(); const server = { once() {}, close() {}, closeAllConnections() { throw new Error('private'); } };
  f.args.express = () => ({ use() {}, listen(_port, _host, cb) { queueMicrotask(cb); return server; } });
  f.args.express.json = () => 'json';
  const running = await startSandboxApi(f.args);
  await assert.rejects(running.close(), { message:'Sandbox API shutdown failed.' });
  assert.equal(f.closed(), 1);
});

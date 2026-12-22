'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const basePath = require.resolve('../../backend/src/services/sandboxBaselineBuilder');
const accountPath = require.resolve('../../backend/src/services/sandboxAccountBaselineBuilder');
const calls = [];
require.cache[basePath] = { id: basePath, filename: basePath, loaded: true, exports: {
  buildSandboxBaseline: async args => { calls.push(['base', args]); return JSON.stringify({ release: args.release, expiresAt: Date.now() + 60000 }); }
} };
require.cache[accountPath] = { id: accountPath, filename: accountPath, loaded: true, exports: {
  buildSandboxAccountBaseline: async args => { calls.push(['role', args]); return JSON.stringify({ fingerprint: args.roleFingerprint }); }
} };
const { measureFreshBaselines, measureFreshFromConfig } = require('../sandbox-fresh-measure.cjs');
const input = () => ({ production: {}, sandbox: {}, key: {}, release: 'a'.repeat(40),
  productionDatabaseFingerprint: 'b'.repeat(64), productionRoleFingerprint: 'c'.repeat(64),
  keyRoleFingerprint: 'e'.repeat(64) });

test('measures base and separately pinned key authority', async () => {
  calls.length = 0; const data = input();
  const result = await measureFreshBaselines(data);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1].client, data.key);
  assert.equal(JSON.parse(result.key).fingerprint, data.keyRoleFingerprint);
  assert.equal(calls[1][1].base.release, data.release);
});

test('rejects shared clients or role identities before measurement', async () => {
  calls.length = 0; const data = input(); data.key = data.production;
  await assert.rejects(measureFreshBaselines(data));
  data.key = {}; data.keyRoleFingerprint = data.productionRoleFingerprint;
  await assert.rejects(measureFreshBaselines(data));
  assert.equal(calls.length, 0);
});

test('connects sandbox through the bridge and always closes every client', async () => {
  const data = input(); const events = [];
  const config = { productionUrl: 'postgres://x:y@127.0.0.1:5432/main', sandboxUrl: 'postgres://x:y@127.0.0.1:55432/getprio_sandbox',
    keyUrl: 'postgres://c:d@127.0.0.1:5432/main',
    productionDatabaseFingerprint: data.productionDatabaseFingerprint, productionRoleFingerprint: data.productionRoleFingerprint,
    keyRoleFingerprint: data.keyRoleFingerprint, release: data.release };
  const make = label => ({ async connect() { events.push('connect:' + label); }, async end() { events.push('end:' + label); } });
  const deps = { Client: function Client() {}, createPrimary: ({ connectionString }) => () => make(connectionString),
    createSandbox: () => make('bridge'), measure: async () => { throw new Error('sensitive details'); } };
  await assert.rejects(measureFreshFromConfig(config, deps), error => error.message === 'Sandbox measurement unavailable');
  assert.equal(events.filter(v => v.startsWith('connect:')).length, 3);
  assert.equal(events.filter(v => v.startsWith('end:')).length, 3);
  assert.ok(events.includes('connect:bridge'));
  events.length = 0;
  await assert.rejects(measureFreshFromConfig({ ...config, keyUrl: 'postgres://x:y@remote.example/main' }, deps));
  assert.deepEqual(events, []);
  const failingBridge = { ...deps, createSandbox: () => { throw new Error('private bridge details'); } };
  await assert.rejects(measureFreshFromConfig(config, failingBridge), error => error.message === 'Sandbox measurement unavailable');
  assert.equal(events.filter(v => v.startsWith('end:')).length, 1);
});

test('measurement CLI rejects oversized input without echoing it', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '../sandbox-fresh-measure.cjs')], {
    input: 's'.repeat(20000), encoding: 'utf8', timeout: 3000
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /s{100}/);
});

test('measurement CLI does not echo malformed private configuration', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '../sandbox-fresh-measure.cjs')], {
    input: '{private-secret-invalid', encoding: 'utf8', timeout: 3000
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /private-secret/);
});

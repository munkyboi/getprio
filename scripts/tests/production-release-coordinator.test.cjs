'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const transaction = require('../production-static-transaction.cjs');
const coordinator = require('../production-release-coordinator.cjs');
const { backendAdapter } = require('../production-backend-bridge.cjs');

function fixture(run) {
  const calls = [], originals = [];
  const manifest = Buffer.from('synthetic manifest');
  const anchor = crypto.createHash('sha256').update(manifest).digest('hex');
  const replace = (object, key, value) => { originals.push([object, key, object[key]]); object[key] = value; };
  replace(transaction, 'verifyProductionBoundary', () => calls.push('boundary'));
  replace(transaction, 'prepareProduction', () => { calls.push('prepare'); return anchor; });
  replace(transaction, 'publishProduction', () => calls.push('publish'));
  replace(transaction, 'recoverProduction', () => calls.push('static-recover'));
  replace(fs, 'openSync', (name) => String(name).endsWith('/manifest') ? 101 : String(name).includes('/release-') ? 102 : 100);
  replace(fs, 'fstatSync', (fd) => fd === 100 ? { isDirectory: () => true, uid: 0, mode: 0o700 } : { isFile: () => true, uid: 0, nlink: 1, mode: 0o600, size: manifest.length });
  replace(fs, 'readFileSync', () => manifest);
  replace(fs, 'fchmodSync', () => {});
  replace(fs, 'writeFileSync', () => {});
  replace(fs, 'fsyncSync', () => {});
  replace(fs, 'closeSync', () => {});
  const context = { state: '/synthetic/state' };
  const env = { JWT_SECRET: 'x'.repeat(32), LEGACY_SHARED_SECRET_COMPATIBILITY: 'true', GOOGLE_CLIENT_SECRET: 'synthetic' };
  const backend = { apply: () => { calls.push('backend-apply'); return 'ready'; }, recoverStopped: () => calls.push('backend-recover'), verifyRecovered: () => { calls.push('verify-recovered'); return true; } };
  try { run({ calls, context, env, anchor, backend }); }
  finally { for (const [object, key, original] of originals) object[key] = original; }
}

test('OAuth drift refuses before the static transaction prepares', () => fixture(({ calls, context, env }) => {
  assert.throws(() => coordinator.prepare({ context, lockFd: 5, inventoryDigest: 'a'.repeat(64), effectiveBefore: env, effectiveAfter: { ...env, GOOGLE_CLIENT_SECRET: 'changed' } }), /OAuth configuration changed/);
  assert.deepEqual(calls, ['boundary']);
}));

test('known backend failure recovers backend and static; unknown outcome holds', () => fixture(({ calls, context, anchor, backend }) => {
  backend.apply = () => { calls.push('backend-apply'); return 'failed-stopped'; };
  assert.throws(() => coordinator.apply({ context, lockFd: 5, anchor, backend }), /known-state recovery completed/);
  assert.deepEqual(calls, ['boundary', 'publish', 'backend-apply', 'backend-recover', 'static-recover', 'verify-recovered']);
  calls.length = 0;
  backend.apply = () => { calls.push('backend-apply'); throw new Error('timeout'); };
  assert.throws(() => coordinator.apply({ context, lockFd: 5, anchor, backend }), /timeout/);
  assert.deepEqual(calls, ['boundary', 'publish', 'backend-apply']);
}));

test('failed recovery verification retains an incomplete result', () => fixture(({ context, anchor, backend }) => {
  backend.apply = () => 'failed-stopped';
  backend.verifyRecovered = () => false;
  assert.throws(() => coordinator.apply({ context, lockFd: 5, anchor, backend }), /Recovery verification failed/);
}));

test('already recovered backend restores static without repeating backend rollback', () => fixture(({ calls, context, anchor, backend }) => {
  backend.apply = () => { calls.push('backend-apply'); return 'recovered'; };
  assert.throws(() => coordinator.apply({ context, lockFd: 5, anchor, backend }), /known-state recovery completed/);
  assert.deepEqual(calls, ['boundary', 'publish', 'backend-apply', 'static-recover', 'verify-recovered']);
}));

test('bridge recovered response drives static rollback and verification', () => fixture(({ calls, context, anchor }) => {
  const backend = backendAdapter({ id: 'a'.repeat(24), anchor, lockFd: 5 }, (_exe, _args, options) => {
    const request = JSON.parse(options.input);
    calls.push(request.operation);
    return { status: 0, stdout: request.operation === 'apply' ? 'recovered\n' : 'verified\n' };
  });
  assert.throws(() => coordinator.apply({ context, lockFd: 5, anchor, backend }), /known-state recovery completed/);
  assert.deepEqual(calls, ['boundary', 'publish', 'apply', 'static-recover', 'verify-recovered']);
}));

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const baseline = require('../src/services/sandboxBaseline');

test('authority loader rejects a role file from another baseline generation', () => {
  const saved = Object.fromEntries(['lstatSync', 'openSync', 'fstatSync', 'readFileSync', 'closeSync'].map(k => [k, fs[k]]));
  const original = baseline.loadSandboxBaseline;
  const now = Date.now();
  const stat = { uid: 0, mode: 0o640, nlink: 1, size: 0, dev: 1, ino: 2, mtimeMs: 1, ctimeMs: 1,
    isFile: () => true, isSymbolicLink: () => false };
  let raw = '';
  try {
    baseline.loadSandboxBaseline = () => ({ issuedAt: now, expiresAt: now + 60000, productionClusterId: '1', productionDatabaseId: '2' });
    const { createAuthorityBaseline } = require('../src/services/sandboxAuthorityBaseline');
    fs.lstatSync = () => ({ ...stat, size: Buffer.byteLength(raw) });
    fs.fstatSync = () => ({ ...stat, size: Buffer.byteLength(raw) });
    fs.openSync = () => 3; fs.closeSync = () => {}; fs.readFileSync = () => raw;
    const loaders = [createAuthorityBaseline('/synthetic-account', 'Account').loadSandboxAccountBaseline,
      createAuthorityBaseline('/synthetic-key', 'Key').loadSandboxAccountBaseline];
    const role = { version: 1, release: 'a'.repeat(40), roleId: '3', issuedAt: now, expiresAt: now + 60000 };
    raw = JSON.stringify(role);
    for (const load of loaders) assert.equal(load(role.release).roleId, '3');
    raw = JSON.stringify({ ...role, issuedAt: now - 1 });
    for (const load of loaders) assert.throws(() => load(role.release), /baseline unavailable/);
    raw = JSON.stringify({ ...role, issuedAt: now + 1 });
    for (const load of loaders) assert.throws(() => load(role.release), /baseline unavailable/);
  } finally { Object.assign(fs, saved); baseline.loadSandboxBaseline = original; delete require.cache[require.resolve('../src/services/sandboxAuthorityBaseline')]; }
});

test('both authority readers reject mixed generations at every publication step', () => {
  const saved = Object.fromEntries(['lstatSync', 'openSync', 'fstatSync', 'readFileSync', 'closeSync'].map(k => [k, fs[k]]));
  const original = baseline.loadSandboxBaseline;
  const now = Date.now(); const release = 'a'.repeat(40); let generation = now - 100; let nextFd = 10;
  const data = new Map(); const fds = new Map();
  const role = (id, issuedAt) => JSON.stringify({ version: 1, release, roleId: id, issuedAt, expiresAt: now + 60000 });
  const metadata = raw => ({ uid: 0, mode: 0o640, nlink: 1, size: Buffer.byteLength(raw), dev: 1, ino: 2, mtimeMs: 1, ctimeMs: 1,
    isFile: () => true, isSymbolicLink: () => false });
  try {
    baseline.loadSandboxBaseline = () => ({ issuedAt: generation, expiresAt: now + 60000, productionClusterId: '1', productionDatabaseId: '2' });
    const { createAuthorityBaseline } = require('../src/services/sandboxAuthorityBaseline');
    const account = createAuthorityBaseline('/account', 'Account').loadSandboxAccountBaseline;
    const key = createAuthorityBaseline('/key', 'Key').loadSandboxAccountBaseline;
    data.set('/account', role('3', generation)); data.set('/key', role('4', generation));
    fs.lstatSync = path => metadata(data.get(path));
    fs.openSync = path => { const fd = nextFd++; fds.set(fd, path); return fd; };
    fs.fstatSync = fd => metadata(data.get(fds.get(fd)));
    fs.readFileSync = fd => data.get(fds.get(fd)); fs.closeSync = fd => fds.delete(fd);
    assert.equal(account(release).roleId, '3'); assert.equal(key(release).roleId, '4');
    data.set('/account', role('3', now));
    assert.throws(() => account(release), /baseline unavailable/); assert.equal(key(release).roleId, '4');
    data.set('/key', role('4', now));
    assert.throws(() => account(release), /baseline unavailable/); assert.throws(() => key(release), /baseline unavailable/);
    generation = now;
    assert.equal(account(release).roleId, '3'); assert.equal(key(release).roleId, '4');
  } finally { Object.assign(fs, saved); baseline.loadSandboxBaseline = original; delete require.cache[require.resolve('../src/services/sandboxAuthorityBaseline')]; }
});

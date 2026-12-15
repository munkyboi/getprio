'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NEW_HASHES, makeUpgrade, saveAnchor } = require('../production-launcher-upgrade-command.cjs');
const replacements = Object.fromEntries(Object.keys(NEW_HASHES).map((name) => [name, fs.readFileSync(path.join(__dirname, '..', name))]));

test('fixed bytes are prepared, durably anchored, applied and verified in order', () => {
  const events = [], anchor = 'a'.repeat(64);
  const primitive = {prepare: () => {events.push('prepare'); return anchor;}, apply: ({anchor: value}) => {assert.equal(value, anchor); events.push('apply');}, verifyComplete: () => events.push('complete')};
  const run = makeUpgrade({primitive, boundary: () => events.push('boundary'), verify: () => {}, persist: (_journal, value) => {assert.equal(value, anchor); events.push('persist');}});
  assert.equal(run({id: 'b'.repeat(24), lockFd: 3, replacements}), 'verified');
  assert.deepEqual(events, ['boundary', 'prepare', 'persist', 'boundary', 'apply', 'complete']);
});

test('invalid bytes and anchor write failure never apply', () => {
  let applied = false;
  const primitive = {prepare: () => 'a'.repeat(64), apply: () => {applied = true;}, verifyComplete: () => {}};
  const run = makeUpgrade({primitive, boundary: () => {}, verify: () => {}, persist: () => {throw Error('write failed');}});
  assert.throws(() => run({id: 'b'.repeat(24), lockFd: 3, replacements: {...replacements, 'production-release-pm2.py': Buffer.from('wrong')}}), /Invalid fixed/);
  assert.throws(() => run({id: 'b'.repeat(24), lockFd: 3, replacements}), /write failed/);
  assert.equal(applied, false);
});

test('anchor is private, exclusive and exact', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'upgrade-anchor-'));
  try {
    saveAnchor(dir, 'a'.repeat(64));
    const file = path.join(dir, 'caller-anchor');
    assert.equal(fs.readFileSync(file, 'utf8'), 'a'.repeat(64) + '\n');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.throws(() => saveAnchor(dir, 'a'.repeat(64)));
  } finally {fs.rmSync(dir, {recursive: true, force: true});}
});

test('pending recovery uses only a protected exact anchor and explicit completion choice', () => {
  const { makeRecovery } = require('../production-launcher-upgrade-command.cjs');
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'upgrade-recovery-'));
  const id = 'c'.repeat(24), journal = path.join(root, 'upgrade.' + id);
  fs.mkdirSync(journal, {mode: 0o700});
  try {
    saveAnchor(journal, 'd'.repeat(64));
    const calls = [];
    const primitive = {recover: ({anchor}) => {calls.push(['recover', anchor]); return 'recovered';}, verifyComplete: ({anchor}) => {calls.push(['complete', anchor]); return 'verified';}};
    const run = makeRecovery({primitive, boundary: () => {}, verify: () => {}, directory: root, owner: process.getuid()});
    assert.equal(run({id, lockFd: 3, completed: false}), 'recovered');
    assert.equal(run({id, lockFd: 3, completed: true}), 'verified');
    assert.deepEqual(calls, [['recover', 'd'.repeat(64)], ['complete', 'd'.repeat(64)]]);
    fs.chmodSync(path.join(journal, 'caller-anchor'), 0o644);
    assert.throws(() => run({id, lockFd: 3, completed: false}), /Unsafe upgrade anchor/);
  } finally {fs.rmSync(root, {recursive: true, force: true});}
});

test('lost lock after anchoring stops before apply', () => {
  let checks = 0, applied = false;
  const primitive = {prepare: () => 'a'.repeat(64), apply: () => {applied = true;}, verifyComplete: () => {}};
  const run = makeUpgrade({primitive, boundary: () => {if (++checks === 2) throw Error('lock lost');}, verify: () => {}, persist: () => {}});
  assert.throws(() => run({id: 'b'.repeat(24), lockFd: 3, replacements}), /lock lost/);
  assert.equal(applied, false);
});

test('installed binding supplies the fixed root inventory and host boundary', () => {
  const { makeInstalled } = require('../production-launcher-upgrade-command.cjs');
  let called = false;
  const primitive = {prepare: ({verify, boundary}) => {boundary(); verify([{path: '/fixed'}]); throw Error('stop before journal');}};
  const command = {verifyBoundary: (fd) => assert.equal(fd, 3), fixedRoots: () => ['/fixed']};
  const closure = {assertMatches: (roots, records, owner, workspaces) => {
    assert.deepEqual(roots, ['/fixed']); assert.deepEqual(records, [{path: '/fixed'}]); assert.equal(owner, 0);
    assert.deepEqual(workspaces, ['/var/www/getprio/backend', '/var/www/getprio/developer-portal', '/var/www/getprio/frontend', '/var/www/getprio/platform-dashboard']); called = true;
  }};
  const binding = makeInstalled({primitive, command, closure});
  assert.throws(() => binding.upgrade({id: 'b'.repeat(24), lockFd: 3, replacements}), /stop before journal/);
  assert.equal(called, true);
});

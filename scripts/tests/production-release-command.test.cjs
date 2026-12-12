'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeCommand, oldCommit } = require('../production-release-command.cjs');
const args = { id: 'a'.repeat(24), target: 'b'.repeat(40), digest: 'c'.repeat(64), lockFd: 5 };

test('locked command checks host and closure before reading runtime and releasing', () => {
  const events = [], parse = () => ({}), baseline = { clusterId: '1', databaseId: '2', roleId: '3' };
  const command = makeCommand({ boundary: (fd) => { assert.equal(fd, 5); events.push('boundary'); },
    verifyClosure: () => events.push('closure'), loadParser: () => (events.push('parser'), parse),
    baseline: () => (events.push('baseline'), baseline), old: () => (events.push('old'), 'd'.repeat(40)),
    inherited: () => (events.push('inherited'), {}), current: () => (events.push('current'), { DATABASE_URL: 'postgresql://u@127.0.0.1:5432/db' }),
    release: (request) => { events.push('release'); assert.equal(request.schemaRequest.expected, baseline); assert.equal(request.target, args.target); return 'released'; } });
  assert.equal(command(args), 'released');
  assert.deepEqual(events, ['boundary', 'closure', 'parser', 'baseline', 'old', 'inherited', 'current', 'release']);
  events.length = 0;
  const failed = makeCommand({ boundary: () => {}, verifyClosure: () => { throw new Error('closure refused'); }, release: () => assert.fail('no release') });
  assert.throws(() => failed(args), /closure refused/);
  assert.throws(() => command({ ...args, target: 'bad' }), /Invalid/);
  assert.deepEqual(events, []);
});

test('checkout must have exact fetched target and clean tracked state', () => {
  const old = 'd'.repeat(40), calls = [];
  const spawn = (_program, command) => {
    const sub = command.slice(4); calls.push(sub);
    if (sub[0] === 'status') return { status: 0, stdout: '' };
    return { status: 0, stdout: sub.includes('HEAD^{commit}') ? old + '\n' : args.target + '\n' };
  };
  assert.equal(oldCommit(args.target, spawn), old);
  assert.equal(calls.length, 3);
  assert.throws(() => oldCommit('e'.repeat(40), spawn), /Checkout/);
  assert.throws(() => oldCommit(args.target, () => ({ status: 1 })), /Git state/);
});

test('a failure at any protected input prevents release', () => {
  const parse = () => ({});
  const deps = { boundary: () => {}, verifyClosure: () => {}, loadParser: () => parse,
    baseline: () => ({ clusterId: '1', databaseId: '2', roleId: '3' }), old: () => 'd'.repeat(40),
    inherited: () => ({}), current: () => ({ DATABASE_URL: 'postgresql://u@127.0.0.1:5432/db' }),
    release: () => assert.fail('release must not run') };
  for (const stage of ['boundary', 'verifyClosure', 'loadParser', 'baseline', 'old', 'inherited', 'current']) {
    assert.throws(() => makeCommand({ ...deps, [stage]: () => { throw new Error('refused ' + stage); } })(args), new RegExp('refused ' + stage));
  }
});

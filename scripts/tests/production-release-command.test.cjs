'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeCommand, verifyTarget, verifyLiveSource, protectedOldCommit, advanceSourceBaseline } = require('../production-release-command.cjs');
const args = { id: 'a'.repeat(24), target: 'b'.repeat(40), digest: 'c'.repeat(64), lockFd: 5 };

test('direct executable invocation without bootstrap refuses', () => {
  const result = spawnSync(process.execPath, [require.resolve('../production-release-command.cjs'), args.id, args.target, args.digest], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Protected release unavailable/);
});

test('locked command checks host and closure before reading runtime and releasing', () => {
  const events = [], parse = () => ({}), baseline = { clusterId: '1', databaseId: '2', roleId: '3' };
  const command = makeCommand({ boundary: (fd) => { assert.equal(fd, 5); events.push('boundary'); },
    verifyClosure: () => events.push('closure'), loadParser: () => (events.push('parser'), parse),
    baseline: () => (events.push('baseline'), baseline), verifyTarget: () => events.push('target'), expectedOld: () => (events.push('source-baseline'), 'd'.repeat(40)),
    inherited: () => (events.push('inherited'), {}), current: () => (events.push('current'), { DATABASE_URL: 'postgresql://u@127.0.0.1:5432/db' }),
    release: (request) => { events.push('release'); assert.equal(request.schemaRequest.expected, baseline); assert.equal(request.target, args.target); return 'released'; }, verifyLive: () => events.push('live'), advance: () => events.push('advance') });
  assert.equal(command(args), 'released');
  assert.deepEqual(events, ['boundary', 'closure', 'parser', 'baseline', 'target', 'source-baseline', 'inherited', 'current', 'release', 'boundary', 'live', 'advance']);
  events.length = 0;
  const failed = makeCommand({ boundary: () => {}, verifyClosure: () => { throw new Error('closure refused'); }, release: () => assert.fail('no release') });
  assert.throws(() => failed(args), /closure refused/);
  assert.throws(() => command({ ...args, target: 'bad' }), /Invalid/);
  assert.deepEqual(events, []);
});

test('target must match the fetched main ref', () => {
  const spawn = () => ({ status: 0, stdout: args.target + '\n' });
  assert.equal(verifyTarget(args.target, spawn), undefined);
  assert.throws(() => verifyTarget('e'.repeat(40), spawn), /Target ref/);
  assert.throws(() => verifyTarget(args.target, () => ({ status: 1 })), /Git state/);
});

test('live source verifier receives exact target and lock, and refuses uncertainty', () => {
  const old = 'd'.repeat(40), spawn = (program, argv, options) => {
    assert.equal(program, '/usr/bin/python3'); assert.equal(argv.at(-1), '--verify-live');
    assert.equal(options.stdio[5], 5); assert.deepEqual(JSON.parse(options.input), { id: args.id, old, new: args.target });
    return { status: 0, stdout: 'verified\n' };
  };
  assert.equal(verifyLiveSource(5, args.id, old, args.target, spawn), undefined);
  assert.throws(() => verifyLiveSource(2, args.id, old, args.target, spawn), /Invalid/);
  assert.throws(() => verifyLiveSource(5, args.id, old, args.target, () => ({ status: 1 })), /retain pending/);
});

test('a failure at any protected input prevents release', () => {
  const parse = () => ({});
  const deps = { boundary: () => {}, verifyClosure: () => {}, loadParser: () => parse,
    baseline: () => ({ clusterId: '1', databaseId: '2', roleId: '3' }), verifyTarget: () => {}, expectedOld: () => 'd'.repeat(40),
    inherited: () => ({}), current: () => ({ DATABASE_URL: 'postgresql://u@127.0.0.1:5432/db' }),
    release: () => assert.fail('release must not run') };
  for (const stage of ['boundary', 'verifyClosure', 'loadParser', 'baseline', 'verifyTarget', 'expectedOld', 'inherited', 'current']) {
    assert.throws(() => makeCommand({ ...deps, [stage]: () => { throw new Error('refused ' + stage); } })(args), new RegExp('refused ' + stage));
  }

});

test('source baseline rejects altered permissions, duplicate keys and links', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'source-baseline-'));
  try {
    const file = path.join(dir, 'baseline'), value = 'd'.repeat(40);
    fs.writeFileSync(file, JSON.stringify({ commit: value }), { mode: 0o600 });
    assert.equal(protectedOldCommit(file, process.geteuid()), value);
    fs.chmodSync(file, 0o644); assert.throws(() => protectedOldCommit(file, process.geteuid()), /Unsafe/);
    fs.chmodSync(file, 0o600); fs.writeFileSync(file, `{"commit":"${value}","commit":"${value}"}`);
    assert.throws(() => protectedOldCommit(file, process.geteuid()), /Invalid/);
    fs.symlinkSync(file, path.join(dir, 'link')); assert.throws(() => protectedOldCommit(path.join(dir, 'link'), process.geteuid()));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('post-release failure never advances the source baseline', () => {
  const deps = { boundary: () => {}, verifyClosure: () => {}, loadParser: () => () => ({}),
    baseline: () => ({ clusterId: '1', databaseId: '2', roleId: '3' }), verifyTarget: () => {}, expectedOld: () => 'd'.repeat(40),
    inherited: () => ({}), current: () => ({ DATABASE_URL: 'postgresql://u@127.0.0.1:5432/db' }),
    release: () => 'released', verifyLive: () => { throw new Error('live refused'); }, advance: () => assert.fail('must not advance') };
  assert.throws(() => makeCommand(deps)(args), /live refused/);
  assert.throws(() => makeCommand({ ...deps, release: () => 'recovered' })(args), /outcome unavailable/);
});

test('source baseline advances atomically on Linux and rejects stale old', { skip: process.platform !== 'linux' }, () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'advance-baseline-'));
  try {
    const file = path.join(dir, 'production-source-baseline.json'), old = 'd'.repeat(40);
    fs.writeFileSync(file, JSON.stringify({ commit: old }), { mode: 0o600 });
    advanceSourceBaseline(args.id, old, args.target, dir, process.geteuid());
    assert.equal(protectedOldCommit(file, process.geteuid()), args.target);
    assert.throws(() => advanceSourceBaseline('e'.repeat(24), old, args.target, dir, process.geteuid()), /changed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('baseline fsync failures leave old or new state for pending recovery', { skip: process.platform !== 'linux' }, () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'advance-failure-'));
  const original = fs.fsyncSync, old = 'd'.repeat(40), file = path.join(dir, 'production-source-baseline.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ commit: old }), { mode: 0o600 });
    fs.fsyncSync = (fd) => { if (fs.fstatSync(fd).isFile()) throw new Error('file fsync failed'); return original(fd); };
    assert.throws(() => advanceSourceBaseline(args.id, old, args.target, dir, process.geteuid()), /file fsync failed/);
    assert.equal(protectedOldCommit(file, process.geteuid()), old);
    fs.fsyncSync = (fd) => { if (fs.fstatSync(fd).isDirectory()) throw new Error('directory fsync failed'); return original(fd); };
    assert.throws(() => advanceSourceBaseline('f'.repeat(24), old, args.target, dir, process.geteuid()), /directory fsync failed/);
    assert.equal(protectedOldCommit(file, process.geteuid()), args.target);
  } finally { fs.fsyncSync = original; fs.rmSync(dir, { recursive: true, force: true }); }
});

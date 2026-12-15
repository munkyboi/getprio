'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { measureEffectiveEnvironment, capturePm2Environment, captureCurrentEnvironment, verifyStagedSource, verifySchemaChild, makeInspector, makeCandidateInspector, makeTransaction, makeUploadTransaction, makeSourceUploadTransaction, release } = require('../production-release-launcher.cjs');
const preflight = require('../production-deploy-preflight.cjs');
const parse = (text) => Object.fromEntries(text.trim().split('\n').filter(Boolean).map((line) => line.split('=')));

test('source stage holds the writer lock before uploading and refuses uncertain results', () => {
  const request = { context: { stage: '/root/getprio-runtime-lock/static-stage.' + 'a'.repeat(24) }, lockFd: 5, target: 'b'.repeat(40), expectedStaticDigest: 'c'.repeat(64) };
  const events = [];
  const run = makeSourceUploadTransaction((program, args, options) => {
    events.push('source'); assert.equal(program, '/usr/bin/python3');
    assert.deepEqual(args, ['-I', '/root/getprio-runtime-lock/production-source-stage.py', 'a'.repeat(24), request.target]);
    assert.equal(options.stdio[5], 5); assert.equal(options.env.GETPRIO_RUNTIME_LOCK_FD, '5');
    return { status: 0, stdout: 'verified\n' };
  }, (value) => { events.push('upload'); assert.equal(value, request); return 'released'; });
  assert.equal(run(request), 'released');
  assert.deepEqual(events, ['source', 'upload']);
  assert.throws(() => makeSourceUploadTransaction(() => ({ status: 1 }), () => assert.fail('must not upload'))(request), /retain pending/);
  assert.throws(() => run({ ...request, target: 'bad' }), /Invalid/);
  assert.throws(() => run({ ...request, expectedStaticDigest: 'bad' }), /Invalid/);
  assert.throws(() => run({ ...request, context: { stage: '/tmp/static-stage.' + 'a'.repeat(24) } }), /Invalid/);
});

test('upload passes stdin and lock to receiver before transaction and stops on uncertainty', () => {
  const request = { context: { stage: '/root/getprio-runtime-lock/static-stage.' + 'a'.repeat(24) }, lockFd: 5, target: 'b'.repeat(40), expectedStaticDigest: 'c'.repeat(64) };
  const events = [];
  const run = makeUploadTransaction((program, args, options) => {
    events.push('receiver'); assert.equal(program, '/usr/bin/python3'); assert.equal(options.stdio[0], 0); assert.equal(options.stdio[5], 5);
    assert.equal(args[1], '/root/getprio-runtime-lock/production-static-stage.py');
    return { status: 0, stdout: 'verified\n' };
  }, (value) => { events.push('transaction'); assert.equal(value, request); return 'released'; });
  assert.equal(run(request), 'released');
  assert.deepEqual(events, ['receiver', 'transaction']);
  const fail = makeUploadTransaction(() => ({ status: 1 }), () => assert.fail('must not transact'));
  assert.throws(() => fail(request), /retain pending/);
  assert.throws(() => run({ ...request, expectedStaticDigest: 'bad' }), /Invalid/);
});

test('transaction runs full preflight before staging or applying', () => {
  const events = [], id = 'a'.repeat(24), target = 'c'.repeat(40), context = { stage: '/root/getprio-runtime-lock/static-stage.' + id };
  const expectedStaticDigest = crypto.createHash('sha256').update('[]').digest('hex');
  const run = makeTransaction({ preflightCheck: () => events.push('preflight'), capture: () => (events.push('current'), {}), measure: () => (events.push('candidate'), {}),
    inventory: () => (events.push('inventory'), []), prepare: () => (events.push('static-prepare'), 'static-anchor'),
    backendPrepare: (_operation, options) => { assert.equal(options.target, target); events.push('backend-prepare'); return 'backend-anchor'; }, makeBackend: () => (events.push('backend-adapter'), {}),
    apply: () => (events.push('apply'), 'released') });
  assert.equal(run({ context, lockFd: 5, expectedStaticDigest, target }), 'released');
  assert.deepEqual(events, ['preflight', 'current', 'candidate', 'inventory', 'static-prepare', 'backend-prepare', 'backend-adapter', 'apply']);
  const fail = makeTransaction({ preflightCheck: () => { throw new Error('preflight hold'); } });
  assert.throws(() => fail({ context, lockFd: 5, expectedStaticDigest }), /preflight hold/);
  const backendFail = makeTransaction({ preflightCheck: () => {}, capture: () => ({}), measure: () => ({}), inventory: () => [], prepare: () => 'static-anchor',
    backendPrepare: () => { throw new Error('backend prepare hold'); }, makeBackend: () => assert.fail('no backend adapter'), apply: () => assert.fail('no apply') });
  assert.throws(() => backendFail({ context, lockFd: 5, expectedStaticDigest }), /backend prepare hold/);
  events.length = 0;
  assert.throws(() => run({ context, lockFd: 5, expectedStaticDigest: 'b'.repeat(64) }), /digest changed/);
  assert.deepEqual(events, ['preflight', 'current', 'candidate', 'inventory']);
});

test('schema child receives secret only over stdin and drops privileges', () => {
  const id = 'a'.repeat(24), request = { database: { url: 'synthetic-secret' }, expected: {}, id };
  let call;
  const spawn = (program, args, options) => { call = { program, args, options }; return { status: 0, stdout: 'OK\n' }; };
  assert.equal(verifySchemaChild(id, request, spawn), 'verified');
  assert.equal(call.program, '/usr/bin/setpriv');
  assert.deepEqual(call.args.slice(0, 4), ['--reuid=65534', '--regid=65534', '--clear-groups', '/usr/bin/node']);
  assert.equal(call.args.join(' ').includes('synthetic-secret'), false);
  assert.equal(JSON.parse(call.options.input).database.url, 'synthetic-secret');
  assert.throws(() => verifySchemaChild(id, request, () => ({ status: 0, stdout: 'HOLD\n' })), /unavailable/);
});

test('staged verifier uses fixed executable and inherited lock, refusing uncertain output', () => {
  let request;
  const spawn = (program, args, options) => { request = { program, args, options }; return { status: 0, stdout: 'verified\n' }; };
  assert.equal(verifyStagedSource(5, 'a'.repeat(24), 'b'.repeat(40), 'c'.repeat(40), spawn), 'verified');
  assert.equal(request.program, '/usr/bin/python3');
  assert.deepEqual(request.args, ['-I', '/root/getprio-runtime-lock/production-stage-verifier.py']);
  assert.equal(request.options.stdio[5], 5);
  assert.deepEqual(JSON.parse(request.options.input), { id: 'a'.repeat(24), old: 'b'.repeat(40), new: 'c'.repeat(40) });
  assert.throws(() => verifyStagedSource(5, 'a'.repeat(24), 'b'.repeat(40), 'c'.repeat(40), () => ({ status: 0, stdout: 'bad\n' })), /unavailable/);
  assert.throws(() => verifyStagedSource(5, '../', 'b'.repeat(40), 'c'.repeat(40), spawn), /Invalid/);
});

test('locked inspection checks boundary before configuration and accepts verified input', () => {
  const events = [];
  const verify = (_, fd) => { events.push('lock'); if (fd !== 4) throw new Error('invalid lock'); };
  const capture = () => { events.push('capture'); return { secret: 'never returned' }; };
  const check = () => events.push('check');
  const inspect = makeInspector(verify, capture, check);
  assert.throws(() => inspect(null, -1, parse), /invalid lock/);
  assert.deepEqual(events, ['lock']);
  events.length = 0;
  assert.equal(inspect(null, 4, parse), 'verified-current-configuration');
  assert.deepEqual(events, ['lock', 'capture', 'check']);
});

test('candidate inspection detects OAuth drift after lock verification', () => {
  const events = [];
  const base = { JWT_SECRET: 'x'.repeat(32), LEGACY_SHARED_SECRET_COMPATIBILITY: 'true', GOOGLE_CLIENT_SECRET: 'original' };
  const inspect = makeCandidateInspector(() => events.push('lock'), () => base, () => ({ ...base, GOOGLE_CLIENT_SECRET: 'changed' }), preflight.assertLegacyConfig, preflight.assertOAuthConfigPreserved);
  assert.throws(() => inspect({}, 4), /OAuth configuration changed/);
  assert.deepEqual(events, ['lock']);
  const unchanged = makeCandidateInspector(() => {}, () => base, () => ({ ...base }), preflight.assertLegacyConfig, preflight.assertOAuthConfigPreserved);
  assert.equal(unchanged({}, 4), 'verified-candidate-configuration');
});

test('measures inherited and overriding local file precedence', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'getprio-env-test-'));
  try {
    fs.mkdirSync(path.join(root, 'backend'));
    fs.writeFileSync(path.join(root, '.env'), 'GOOGLE=file\nFACEBOOK=root\n', { mode: 0o600 });
    fs.writeFileSync(path.join(root, 'backend/.env.local'), 'GOOGLE=local\n', { mode: 0o600 });
    const result = measureEffectiveEnvironment(root, { GOOGLE: 'inherited' }, parse, process.getuid());
    assert.equal(result.GOOGLE, 'local');
    assert.equal(result.FACEBOOK, 'root');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('captures only nested inherited PM2 strings and refuses unexpected process identity', () => {
  const row = { name: 'getprio-api', pid: 42, pm2_env: { pm_cwd: '/var/www/getprio', pm_exec_path: '/usr/bin/bash', args: ['-c', 'npm --workspace backend run start'], status: 'online', env: { SECRET: 'value', NONSTRING: 42 } } };
  const spawn = () => ({ status: 0, stdout: JSON.stringify([row]) });
  assert.deepEqual(capturePm2Environment(spawn), { SECRET: 'value' });
  assert.throws(() => capturePm2Environment(() => ({ status: 0, stdout: JSON.stringify([row, row]) })), /identity/);
  assert.throws(() => release(), /incomplete/);
});

test('combines PM2 inherited environment with protected local overrides', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'getprio-env-test-'));
  try {
    fs.mkdirSync(path.join(root, 'backend'));
    fs.writeFileSync(path.join(root, 'backend/.env.local'), 'GOOGLE=local\n', { mode: 0o600 });
    const row = { name: 'getprio-api', pid: 42, pm2_env: { pm_cwd: '/var/www/getprio', pm_exec_path: '/usr/bin/bash', args: ['-c', 'npm --workspace backend run start'], status: 'online', env: { GOOGLE: 'pm2', FACEBOOK: 'pm2' } } };
    const env = captureCurrentEnvironment(root, parse, () => ({ status: 0, stdout: JSON.stringify([row]) }), process.getuid());
    assert.equal(env.GOOGLE, 'local');
    assert.equal(env.FACEBOOK, 'pm2');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rejects symlinks and files readable by other users', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'getprio-env-test-'));
  try {
    fs.mkdirSync(path.join(root, 'backend'));
    fs.writeFileSync(path.join(root, '.env'), 'A=b', { mode: 0o644 });
    assert.throws(() => measureEffectiveEnvironment(root, {}, parse, process.getuid()), /Unsafe/);
    fs.unlinkSync(path.join(root, '.env'));
    fs.symlinkSync('/etc/passwd', path.join(root, '.env'));
    assert.throws(() => measureEffectiveEnvironment(root, {}, parse, process.getuid()));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rejects unsafe or symlinked backend directory', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'getprio-env-test-'));
  try {
    const backend = path.join(root, 'backend');
    fs.mkdirSync(backend, { mode: 0o777 });
    fs.chmodSync(backend, 0o777);
    assert.throws(() => measureEffectiveEnvironment(root, {}, parse, process.getuid()), /Unsafe/);
    fs.rmdirSync(backend);
    fs.symlinkSync(fs.realpathSync(os.tmpdir()), backend);
    assert.throws(() => measureEffectiveEnvironment(root, {}, parse, process.getuid()), /Unsafe/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

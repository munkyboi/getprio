'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { measureEffectiveEnvironment, capturePm2Environment, captureCurrentEnvironment, makeInspector, makeCandidateInspector, release } = require('../production-release-launcher.cjs');
const preflight = require('../production-deploy-preflight.cjs');
const parse = (text) => Object.fromEntries(text.trim().split('\n').filter(Boolean).map((line) => line.split('=')));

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

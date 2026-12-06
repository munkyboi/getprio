'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyStatus } = require('../production-deploy-preflight.cjs');
const status = (...items) => Buffer.from(items.join('\0') + '\0');

test('retained recovery artifacts and generated assets pass while arbitrary drift is rejected', () => {
  const retained = status('?? backend/.maintenance-622-d252d5ce/old-src/config.js', '?? frontend/.vendor-623-stage/assets/example.js', '?? frontend/dist-vendor/index.html');
  assert.deepEqual(classifyStatus(retained), []);
  for (const entry of ['?? backend/.maintenance-622-d252d5ce-evil/file', '?? frontend/.vendor-623-stage-evil/file', ' M backend/src/app.js', '?? frontend/unexpected.txt']) {
    assert.deepEqual(classifyStatus(status(entry)), [entry]);
  }
});

test('tracked rename remains blocked including names with spaces', () => {
  assert.deepEqual(classifyStatus(status('R  old name', 'new name')), ['R  old name']);
});

test('effective legacy configuration follows dotenv override precedence and fails closed', () => {
  const { effectiveEnvironment, assertLegacyConfig } = require('../production-deploy-preflight.cjs');
  const jwt = 'x'.repeat(32);
  const effective = effectiveEnvironment({ JWT_SECRET: jwt }, [{ LEGACY_SHARED_SECRET_COMPATIBILITY: 'true' }, {}, {}, {}]);
  assert.doesNotThrow(() => assertLegacyConfig(effective));
  assert.throws(() => assertLegacyConfig(effectiveEnvironment({ JWT_SECRET: jwt }, [{ LEGACY_SHARED_SECRET_COMPATIBILITY: 'true' }, {}, { LEGACY_SHARED_SECRET_COMPATIBILITY: 'false' }, {}])));
  assert.throws(() => assertLegacyConfig({ ...effective, MFA_RECOVERY_PEPPER: 'different' }));
  assert.throws(() => assertLegacyConfig({ ...effective, SANDBOX_ISOLATED_RUNTIME: 'true' }));
  const isolated = effectiveEnvironment({ JWT_SECRET: jwt, SANDBOX_ISOLATED_RUNTIME: 'true' }, [{ LEGACY_SHARED_SECRET_COMPATIBILITY: 'true' }, {}, { SANDBOX_ISOLATED_RUNTIME: 'false' }, {}]);
  assert.equal(isolated.SANDBOX_ISOLATED_RUNTIME, 'true');
  assert.throws(() => assertLegacyConfig(isolated));
});

test('OAuth guard refuses changes without revealing values and respects dotenv overrides', () => {
  const { effectiveEnvironment, assertOAuthConfigPreserved, protectedOAuthKeys } = require('../production-deploy-preflight.cjs');
  const before = Object.fromEntries(protectedOAuthKeys.map((key) => [key, `synthetic-${key}`]));
  assert.doesNotThrow(() => assertOAuthConfigPreserved(before, { ...before }));
  for (const key of protectedOAuthKeys) {
    const after = { ...before, [key]: 'private-synthetic-change' };
    assert.throws(() => assertOAuthConfigPreserved(before, after), (error) => {
      assert.doesNotMatch(error.message, /private-synthetic-change|synthetic-/);
      return /OAuth configuration changed/.test(error.message);
    });
    const removed = { ...before }; delete removed[key];
    assert.throws(() => assertOAuthConfigPreserved(before, removed));
  }
  assert.throws(() => assertOAuthConfigPreserved({}, { GOOGLE_CLIENT_SECRET: '' }));
  assert.throws(() => assertOAuthConfigPreserved(before, { ...before, APPLE_PRIVATE_KEY: null }));
  const inherited = { GOOGLE_CLIENT_SECRET: 'old' };
  const effectiveBefore = effectiveEnvironment(inherited, [{}, {}, {}, {}]);
  const effectiveAfter = effectiveEnvironment(inherited, [{}, {}, {}, { GOOGLE_CLIENT_SECRET: 'new' }]);
  assert.throws(() => assertOAuthConfigPreserved(effectiveBefore, effectiveAfter));
});

test('recovery directory rejects dangling symlinks', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { assertPreservedRoot } = require('../production-deploy-preflight.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'getprio-deploy-guard-'));
  try {
    fs.mkdirSync(path.join(root, 'backend'));
    fs.symlinkSync('/nonexistent-getprio-fixture', path.join(root, 'backend/.maintenance-622-d252d5ce'));
    assert.throws(() => assertPreservedRoot(root, 'backend/.maintenance-622-d252d5ce/'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('deployment patch requires one safe entry per expected key', () => {
  const { validatePatch, allowedPatchKeys } = require('../production-deploy-preflight.cjs');
  const clean = [...allowedPatchKeys].map((key) => `${key}=value`).join('\n') + '\n';
  assert.doesNotThrow(() => validatePatch(clean));
  for (const dirty of [clean + 'BAD-NAME=value\n', clean + 'UNEXPECTED=value\n', clean + 'CUSTOMER_APP_URL=again\n', clean.replace('PAYMONGO_MODE=value', 'PAYMONGO_MODE=value\nEVIL=1'), clean.replace('PAYMONGO_MODE=value', '')]) {
    assert.throws(() => validatePatch(dirty));
  }
});

test('target migration inventory must exactly match the recorded schema', () => {
  const { assertMigrationInventory } = require('../production-deploy-preflight.cjs');
  assert.doesNotThrow(() => assertMigrationInventory(['a.sql', 'b.sql'], ['a.sql', 'b.sql']));
  for (const [repo, applied] of [[['a.sql'], []], [['a.sql'], ['a.sql', 'b.sql']], [[], []], [['a.sql', 'a.sql'], ['a.sql']], [['a.sql'], ['a.sql', ' a.sql ']], [['a.sql'], [' a.sql ']], [['a.sql'], [null]], [[' a.sql'], [' a.sql']]]) {
    assert.throws(() => assertMigrationInventory(repo, applied));
  }
});

test('database check requires an explicit target and refuses PG environment overrides', () => {
  const { assertExplicitDatabaseTarget } = require('../production-deploy-preflight.cjs');
  assert.doesNotThrow(() => assertExplicitDatabaseTarget('postgresql://user:pass@127.0.0.1:5432/app', [{}]));
  for (const url of ['postgresql:///app', 'postgresql://host/app', 'postgresql://user@host/app', 'postgresql://user@host:5432/', 'postgresql://user@host:5432/app?host=other']) {
    assert.throws(() => assertExplicitDatabaseTarget(url, [{}]));
  }
  assert.throws(() => assertExplicitDatabaseTarget('postgresql://user@host:5432/app', [{ PGHOST: 'other' }]));
});

test('privileged schema execution remains disabled', async () => {
  const { assertTargetSchema } = require('../production-deploy-preflight.cjs');
  const original = process.geteuid;
  try {
    process.geteuid = () => 0;
    await assert.rejects(assertTargetSchema('/not-used', '/not-used', {}), /not integrated/);
  } finally { process.geteuid = original; }
});

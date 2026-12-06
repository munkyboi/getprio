import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { verifyTarget } from '../verify-sandbox-database-target.mjs';
const require = createRequire(import.meta.url);
const { verifySandboxConnection } = require('../../backend/src/services/sandboxPoolIdentity');
const environment = { NODE_ENV: 'production', API_ENVIRONMENT: 'sandbox', SANDBOX_ISOLATED_RUNTIME: 'true',
  DEVELOPER_WEBHOOK_DISPATCH_ENABLED: 'false', DATABASE_URL: 'postgres://sandbox@127.0.0.1/synthetic' };
const release = 'a'.repeat(40);
const baseline = { clusterId: '1', databaseId: '2', roleId: '3', productionClusterId: '1', productionDatabaseId: '4' };
const row = { cluster_id: '1', database_id: '2', role_id: '3', rolsuper: false, rolcreatedb: false,
  rolcreaterole: false, rolreplication: false, rolbypassrls: false, replica: false, can_create: false, inherited_elevated: false };
function fixture(overrides = {}) {
  let closed = 0;
  const client = { async connect() {}, async end() { closed++; }, async query() { return { rows: [overrides.row || row] }; } };
  return { args: { environment: overrides.environment || environment, release, loadBaseline: overrides.loadBaseline || (() => baseline),
    createClient: () => client, verifyConnection: verifySandboxConnection }, closed: () => closed };
}
test('accepts verified sandbox identity and closes client', async () => {
  const f = fixture(); await verifyTarget(f.args); assert.equal(f.closed(), 1);
});
test('rejects actual production identity and unsafe role', async () => {
  for (const changed of [{ database_id: '4' }, { rolcreatedb: true }, { inherited_elevated: true }]) {
    const f = fixture({ row: { ...row, ...changed } }); await assert.rejects(verifyTarget(f.args)); assert.equal(f.closed(), 1);
  }
});
test('fails closed for unsafe environment, baseline change and baseline failure', async () => {
  const unsafe = fixture({ environment: { ...environment, API_ENVIRONMENT: 'production' } });
  await assert.rejects(verifyTarget(unsafe.args)); assert.equal(unsafe.closed(), 0);
  let calls = 0;
  const changed = fixture({ loadBaseline: () => (++calls === 1 ? baseline : { ...baseline, databaseId: '5' }) });
  await assert.rejects(verifyTarget(changed.args)); assert.equal(changed.closed(), 1);
  const unavailable = fixture({ loadBaseline: () => { throw new Error('private data'); } });
  await assert.rejects(verifyTarget(unavailable.args), { message: 'Sandbox database target verification failed.' });
});

test('cleanup failure and stalled cleanup fail generically', async () => {
  for (const end of [async () => { throw new Error('private details'); }, () => new Promise(() => {})]) {
    const f = fixture();
    f.args.createClient = () => ({ async connect() {}, async query() { return { rows: [row] }; }, end });
    await assert.rejects(verifyTarget(f.args), { message: 'Sandbox database target verification failed.' });
  }
});

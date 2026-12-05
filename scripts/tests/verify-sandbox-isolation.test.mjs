import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyIsolation } from '../verify-sandbox-isolation.mjs';

const base = { cluster_id: '11', database_id: '22', database_name: 'prod', role_name: 'prod_runtime', rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false };
const client = (...results) => ({ query: async () => results.shift() });
const row = value => ({ rows: [value] });
const sand = (overrides = {}) => ({ ...base, database_id: '23', database_name: 'sandbox', role_name: 'sandbox_runtime', ...overrides });
const noAccess = { rows: [] };
const safeInherited = row({ elevated: false });
const access = (overrides = {}) => row({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, can_connect: false, member_of_runtime: false, ...overrides });

test('accepts distinct database identities and restricted role', async () => {
  assert.deepEqual(await verifyIsolation(client(row(base), access()), client(row(sand()), safeInherited)), { sameCluster: true });
  assert.deepEqual(await verifyIsolation(client(row(base), noAccess), client(row(sand({ cluster_id: '33' })), safeInherited)), { sameCluster: false });
});
test('rejects aliases for the same actual database', async () => {
  await assert.rejects(verifyIsolation(client(row(base)), client(row(sand({ database_id: '22' })))), /same database/);
});
test('rejects elevated sandbox roles', async () => {
  for (const privilege of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls']) {
    await assert.rejects(verifyIsolation(client(row(base)), client(row(sand({ [privilege]: true })))), /elevated/);
  }
});
test('rejects production access or runtime membership, including inherited privileges', async () => {
  for (const privilege of ['can_connect', 'member_of_runtime', 'rolsuper']) {
    await assert.rejects(verifyIsolation(client(row(base), access({ [privilege]: true })), client(row(sand()), safeInherited)), /access or administer/);
  }
});
test('fails closed on missing privilege evidence and query failures', async () => {
  await assert.rejects(verifyIsolation(client(row(base), row({})), client(row(sand()), safeInherited)), /incomplete/);
  await assert.rejects(verifyIsolation(client({ rows: [] }), client(row(sand()), safeInherited)), /identity/);
  await assert.rejects(verifyIsolation({ query: async () => { throw new Error('denied'); } }, client(row(sand()), safeInherited)));
});

test('rejects inherited elevated role and missing role on same cluster', async () => {
  await assert.rejects(verifyIsolation(client(row(base)), client(row(sand()), row({ elevated: true }))), /inherited/);
  await assert.rejects(verifyIsolation(client(row(base), noAccess), client(row(sand()), safeInherited)), /missing/);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseRequest, verifyConnection } = require('../production-schema-check.cjs');
const expected = { clusterId: '101', databaseId: '202', roleId: '303' };
const request = { id: 'a'.repeat(24), database: { url: 'postgresql://user:synthetic@127.0.0.1:5432/fixture', ssl: 'false', ca: '', caFile: '' }, expected };
function client(overrides = {}) {
  const calls = [];
  return { calls, async connect() { calls.push('connect'); }, async end() { calls.push('end'); }, async query(sql) {
    calls.push(sql);
    if (sql.includes('pg_control_system')) return { rows: [overrides.identity || { cluster_id: '101', database_id: '202', role_id: '303' }] };
    if (sql.includes('pg_catalog.pg_class')) return { rows: [overrides.table || { relkind: 'r', relpersistence: 'p', relrowsecurity: false, has_children: false, type_id: '25' }] };
    if (sql.startsWith('SELECT filename')) return { rows: (overrides.rows || ['001.sql']).map((filename) => ({ filename })) };
    return { rows: [] };
  } };
}

test('request is canonical, fixed-schema and excludes PG and loader overrides', () => {
  const raw = JSON.stringify(request);
  assert.deepEqual(parseRequest(raw, {}), request);
  for (const invalid of [raw.replace('"id":', '"id":"duplicate","id":'), JSON.stringify({ ...request, id: '../escape' }), JSON.stringify({ ...request, extra: true }), raw + '\n']) {
    assert.throws(() => parseRequest(invalid, {}));
  }
  assert.throws(() => parseRequest(raw, { PGHOST: 'elsewhere' }));
  assert.throws(() => parseRequest(raw, { NODE_OPTIONS: '--require=unexpected' }));
  assert.throws(() => parseRequest(JSON.stringify({ ...request, database: { ...request.database, url: request.database.url + '?host=other' } }), {}));
});

test('same connected client checks identity and exact ledger inside read-only transaction', async () => {
  const c = client();
  await verifyConnection(c, expected, ['001.sql']);
  assert.equal(c.calls[0], 'connect');
  assert.equal(c.calls[1], 'BEGIN TRANSACTION READ ONLY');
  assert.equal(c.calls[2], 'SET LOCAL search_path = pg_catalog');
  assert.match(c.calls[3], /pg_control_system/);
  assert.match(c.calls[4], /pg_catalog\.pg_class/);
  assert.equal(c.calls.at(-2), 'ROLLBACK');
  assert.equal(c.calls.at(-1), 'end');
});

test('wrong identity, unsafe ledger shape and drift fail before success and close connection', async () => {
  for (const options of [{ identity: { cluster_id: '999', database_id: '202', role_id: '303' } }, { table: { relkind: 'v', relpersistence: 'p', relrowsecurity: false, has_children: false, type_id: '25' } }, { table: { relkind: 'r', relpersistence: 'p', relrowsecurity: false, has_children: true, type_id: '25' } }, { rows: [' 001.sql '] }, { rows: ['001.sql', '002.sql'] }]) {
    const c = client(options);
    await assert.rejects(verifyConnection(c, expected, ['001.sql']));
    assert.equal(c.calls.at(-1), 'end');
    if (options.identity) assert.equal(c.calls.some((sql) => sql.includes('pg_catalog.pg_class')), false);
  }
});

test('failed connection still closes client', async () => {
  const c = client();
  c.connect = async () => { c.calls.push('connect'); throw new Error('synthetic connection failure'); };
  await assert.rejects(verifyConnection(c, expected, ['001.sql']));
  assert.deepEqual(c.calls, ['connect', 'end']);
});

test('CLI refusal emits no input values', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '../production-schema-check.cjs')], {
    input: '{"credential":"synthetic-private-value"}', encoding: 'utf8', timeout: 3000,
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'HOLD\n');
  assert.equal(result.stderr, '');
});

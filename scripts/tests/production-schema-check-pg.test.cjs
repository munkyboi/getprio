'use strict';
// Owned, socket-only disposable cluster. The shared fixture retains its data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Client } = require('pg');
const { available, createFixture } = require('./helpers/sandbox-pg-fixture.cjs');
const { verifyConnection } = require('../production-schema-check.cjs');

test('required owned PostgreSQL fixture tools are available', { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== '1' }, () => {
  assert.fail('Required fixture PostgreSQL tools unavailable');
});

test('same-connection identity and exact ledger fail closed on a private cluster', { skip: !available, timeout: 240000 }, async (t) => {
  const { socket, port, user, admin, identify } = await createFixture(t);
  const options = { host: socket, port, user, database: 'fixture_production', ssl: false, connectionTimeoutMillis: 5000, query_timeout: 5000 };
  const target = new Client(options);
  try {
    await target.connect();
    let expected;
    async function verifyOwnedTarget() {
      await identify();
      const result = await target.query(`SELECT current_database() AS name, current_setting('data_directory') AS data_directory,
        inet_server_addr() IS NULL AS unix_socket, (pg_control_system()).system_identifier::text AS cluster_id,
        d.oid::text AS database_id, r.oid::text AS role_id
        FROM pg_database d JOIN pg_roles r ON r.rolname = CURRENT_USER WHERE d.datname = current_database()`);
      assert.equal(result.rows.length, 1);
      const row = result.rows[0];
      assert.equal(row.name, 'fixture_production');
      assert.equal(row.unix_socket, true);
      assert.equal(fs.realpathSync(row.data_directory), fs.realpathSync((await admin.query("SELECT current_setting('data_directory') AS dir")).rows[0].dir));
      const current = { clusterId: row.cluster_id, databaseId: row.database_id, roleId: row.role_id };
      if (expected) assert.deepEqual(current, expected); else expected = current;
    }
    async function change(sql) { await verifyOwnedTarget(); await target.query(sql); }
    async function check(ids = expected, names = ['001.sql']) { return verifyConnection(new Client(options), ids, names); }
    await change('CREATE TABLE public.schema_migrations (filename text NOT NULL)');
    await change("INSERT INTO public.schema_migrations(filename) VALUES ('001.sql')");
    await check();
    await assert.rejects(check({ ...expected, clusterId: '999999999' }));
    await change("INSERT INTO public.schema_migrations(filename) VALUES (' 002.sql ')");
    await assert.rejects(check());
    await change("DELETE FROM public.schema_migrations WHERE filename = ' 002.sql '");
    await change('CREATE TABLE public.fixture_child () INHERITS (public.schema_migrations)');
    await assert.rejects(check());
    await change('DROP TABLE public.fixture_child');
    await change('ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY');
    await assert.rejects(check());
  } finally {
    await target.end().catch(() => {});
    await admin.end();
  }
});

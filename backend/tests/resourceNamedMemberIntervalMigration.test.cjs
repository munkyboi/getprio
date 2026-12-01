const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const databaseUrl = process.env.RESOURCE_LEDGER_TEST_DATABASE_URL;
const migration = fs.readFileSync(path.resolve(__dirname,
  '../../database/migrations/20261202_resource_named_member_interval_exclusion.sql'), 'utf8');

test('protected named reservations enforce only overlapping time ranges',
  { skip: !databaseUrl }, async (t) => {
    const url = new URL(databaseUrl);
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(['/getprio_named_hold_test', '/getprio_ledger_test', '/getprio_test'].includes(url.pathname),
      'Only explicit disposable local databases are allowed');
    const { Client } = require('pg');
    const schema = `named_hold_test_${randomUUID().replaceAll('-', '')}`;
    const first = new Client({ connectionString: databaseUrl });
    const second = new Client({ connectionString: databaseUrl });
    await first.connect();
    await second.connect();
    t.after(async () => {
      await second.end();
      await first.query(`DROP SCHEMA ${schema} CASCADE`);
      await first.end();
    });
    await first.query(`CREATE SCHEMA ${schema}`);
    for (const client of [first, second]) await client.query(`SET search_path TO ${schema}, public`);
    await first.query(`CREATE TABLE resource_ledger_reservations (
      id BIGSERIAL PRIMARY KEY,
      resource_member_id UUID,
      starts_at TIMESTAMPTZ NOT NULL,
      ends_at TIMESTAMPTZ NOT NULL CHECK (ends_at > starts_at),
      state TEXT NOT NULL CHECK (state IN ('protected', 'converted', 'cancelled'))
    );
    CREATE UNIQUE INDEX resource_reservation_named_member_idx
      ON resource_ledger_reservations(resource_member_id)
      WHERE resource_member_id IS NOT NULL AND state='protected';
    CREATE TABLE resource_allocations (
      id BIGSERIAL PRIMARY KEY, resource_member_id UUID, released_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX resource_allocation_named_member_active_idx
      ON resource_allocations(resource_member_id)
      WHERE resource_member_id IS NOT NULL AND released_at IS NULL;`);

    const member = randomUUID();
    const insert = `INSERT INTO resource_ledger_reservations
      (resource_member_id, starts_at, ends_at, state) VALUES ($1,$2,$3,$4)`;
    const hour = (n) => new Date(Date.UTC(2026, 11, 3, n));
    await first.query(insert, [member, hour(9), hour(10), 'protected']);
    await assert.rejects(first.query(insert, [member, hour(10), hour(11), 'protected']),
      { code: '23505' });

    await first.query(migration);
    await first.query(migration); // The SQL transaction may commit before its migration marker is written.
    assert.equal((await first.query(`SELECT count(*)::int AS count FROM resource_ledger_reservations`)).rows[0].count, 1);
    const indexes = (await first.query(`SELECT
      to_regclass('resource_reservation_named_member_idx') AS old_index,
      to_regclass('resource_reservation_named_member_interval_excl') AS interval_index,
      to_regclass('resource_allocation_named_member_active_idx') AS active_index`)).rows[0];
    assert.equal(indexes.old_index, null);
    assert.ok(indexes.interval_index);
    assert.ok(indexes.active_index);
    await first.query('INSERT INTO resource_allocations(resource_member_id) VALUES($1)', [member]);
    await assert.rejects(first.query('INSERT INTO resource_allocations(resource_member_id) VALUES($1)', [member]),
      { code: '23505' });

    await first.query(insert, [member, hour(10), hour(11), 'protected']);
    await first.query(insert, [randomUUID(), hour(9), hour(10), 'protected']);
    await assert.rejects(first.query(insert, [member, hour(9), hour(10), 'protected']),
      { code: '23P01', constraint: 'resource_reservation_named_member_interval_excl' });
    await first.query(insert, [member, hour(9), hour(10), 'converted']);

    // Two transactions contend for the same future interval. The loser must
    // wait for the winner's commit and then receive the database conflict.
    await first.query('BEGIN');
    await second.query('BEGIN');
    await first.query(insert, [member, hour(12), hour(13), 'protected']);
    let settled = false;
    const contender = second.query(insert, [member, hour(12), hour(13), 'protected'])
      .then(() => ({ status: 'fulfilled' }), error => ({ status: 'rejected', code: error.code }))
      .finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(settled, false);
    await first.query('COMMIT');
    assert.deepEqual(await contender, { status: 'rejected', code: '23P01' });
    await second.query('ROLLBACK');
    assert.equal((await first.query(`SELECT count(*)::int AS count FROM resource_ledger_reservations
      WHERE resource_member_id=$1 AND state='protected'`, [member])).rows[0].count, 3);
  });

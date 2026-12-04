const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { loadModuleWithMocks } = require('./helpers/loadModuleWithMocks.cjs');
const databaseUrl = process.env.RESOURCE_LEDGER_TEST_DATABASE_URL;

function loadLifecycle(database) {
  const target = require.resolve('../src/services/queueDayLifecycleService');
  return loadModuleWithMocks(target, { '../config/db': database,
    '../config/env': { waitTimePredictionCaptureEnabled: false } });
}

test('enforced vendor Queue Day writers use location-first PostgreSQL transactions', { skip: !databaseUrl }, async t => {
  const url = new URL(databaseUrl); assert.equal(url.hostname, '127.0.0.1');
  assert.ok(['/getprio_test', '/getprio_ledger_test'].includes(url.pathname));
  const schema = `enforced_intake_${randomUUID().replaceAll('-', '')}`;
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema} -c timezone=UTC`, application_name: schema, max: 8 });
  let eventBarrier = null, failure = null, beforeEvent = null, failOnce = false, afterRollback = null;
  let paidSavepointDeadlineRace = false;
  const database = { pool: { query: (...args) => pool.query(...args), connect: async () => {
    const client = await pool.connect();
    return { release: () => client.release(), query: async (...args) => {
      const sql = String(args[0]);
      if (sql === 'SAVEPOINT bound_paid_issuance' && paidSavepointDeadlineRace) {
        paidSavepointDeadlineRace = false;
        await client.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
      }
      if (sql.includes('INSERT INTO queue_events') && beforeEvent) { beforeEvent.reached(); await beforeEvent.release; }
      const result = await client.query(...args);
      if (sql === 'ROLLBACK' && afterRollback) { const callback = afterRollback; afterRollback = null; await callback(); }
      if (sql.includes('INSERT INTO queue_events') && eventBarrier) { eventBarrier.reached(); await eventBarrier.release; }
      if (failure && sql.includes(failure)) { if (failOnce) failure = null; throw new Error('injected write failure'); }
      return result;
    } };
  } } };
  database.withTransaction = async callback => {
    const client = await database.pool.connect();
    try { await client.query('BEGIN'); const result = await callback(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  };
  const service = loadLifecycle(database);
  const tenant = { _id: '1' }, location = { _id: '10', queueLifecycleMode: 'enforced' };
  const actions = ['pause', 'resume', 'extend', 'close', 'reopen', 'open'];
  const run = (action, options = {}, selected = location) => {
    const current = { actorUserId: '1', actorRole: 'stale', ...options };
    if (action === 'open') return service.openQueueDay(tenant, selected, current);
    if (action === 'extend') return service.extendQueueDay(tenant, selected, { reason: 'Extra service time', ...current });
    if (action === 'close') return service.closeVendorQueueDay(tenant, selected, current);
    if (action === 'reopen') return service.reopenQueueDay(tenant, selected, current);
    return service.setQueueIntake(tenant, selected, action === 'pause' ? 'paused' : 'accepting', current);
  };
  const count = async table => (await pool.query(`SELECT COUNT(*)::int n FROM ${table}`)).rows[0].n;
  const revision = async () => (await pool.query('SELECT revision::text FROM resource_ledger_scopes WHERE tenant_id=1 AND location_id=10')).rows[0]?.revision;
  const day = async () => (await pool.query('SELECT * FROM queue_days WHERE id=1')).rows[0];
  async function reset(action = 'pause') {
    eventBarrier = null; beforeEvent = null; failure = null; failOnce = false; afterRollback = null;
    paidSavepointDeadlineRace = false;
    await pool.query(`TRUNCATE users,tenants,tenant_memberships,tenant_membership_locations,store_locations,
      store_hours,service_counter_assignments,service_counters,vendor_services,location_services,location_resource_pools,
      service_resource_requirements,queue_days,queue_events,queue_day_extensions,queue_notification_outbox,
      tickets,bookings,booking_bundle_items,queue_ticket_segments,resource_ledger_scopes,
      resource_ledger_reservations,resource_allocations,resource_ledger_commands RESTART IDENTITY CASCADE;
      INSERT INTO users VALUES(1,'{}',NULL,NULL),(2,'{}',NULL,NULL);
      INSERT INTO tenants VALUES(1,TRUE),(2,TRUE);
      INSERT INTO tenant_memberships VALUES(1,1,1,'owner',TRUE),(2,2,1,'staff',TRUE);
      INSERT INTO store_locations(id,tenant_id,is_active,queue_lifecycle_mode) VALUES(10,1,TRUE,'enforced'),(20,2,TRUE,'enforced');
      INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed) SELECT 10,day,'00:00','00:00',FALSE FROM generate_series(0,6) day;
      INSERT INTO vendor_services VALUES(1000,1,'Court',TRUE);
      INSERT INTO location_services VALUES(10,1000,1,TRUE);
      INSERT INTO location_resource_pools(tenant_id,location_id,name,capacity) VALUES(1,10,'Courts',4);
      INSERT INTO queue_days(tenant_id,location_id,business_date,state,intake_mode,timezone_snapshot,
        initial_closes_at,current_closes_at,effective_closes_at,opened_at)
        VALUES(1,10,(clock_timestamp() AT TIME ZONE 'Asia/Manila')::date,'open','accepting','Asia/Manila',clock_timestamp()-interval '2 hours',
          clock_timestamp()+interval '10 minutes',clock_timestamp()+interval '10 minutes',clock_timestamp()-interval '2 hours');
      INSERT INTO queue_notification_outbox(idempotency_key,queue_day_id,tenant_id,recipient_key,channel,template_name,deadline_version)
        VALUES('old-warning',1,1,'operators','web_push','queue_closing_15m',1)`);
    if (action === 'open') await pool.query("UPDATE queue_days SET state='unopened',intake_mode=NULL,opened_at=NULL WHERE id=1");
    if (action === 'resume') await pool.query("UPDATE queue_days SET intake_mode='paused' WHERE id=1");
    if (action === 'reopen') await pool.query("UPDATE queue_days SET state='closed',intake_mode=NULL,closed_at=clock_timestamp(),close_source='manual' WHERE id=1");
  }
  function hold(kind = 'after') {
    let reached, release;
    const entered = new Promise(resolve => { reached = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const value = { reached, release: held };
    if (kind === 'before') beforeEvent = value; else eventBarrier = value;
    return { entered, release };
  }
  async function waitForLock(fragment) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const r = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE application_name=$1
        AND wait_event_type='Lock' AND query LIKE $2`, [schema, `%${fragment}%`]);
      if (r.rows.length) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`Missing lock waiter: ${fragment}`);
  }
  async function history() {
    await pool.query(`INSERT INTO tickets(id,tenant_id,location_id,status,current_queue_day_id) VALUES(1,1,10,'called',1);
      UPDATE tickets SET service_started_at=clock_timestamp()-interval '10 minutes' WHERE id=1;
      INSERT INTO resource_allocations(tenant_id,location_id,ticket_id,pool_id,pool_revision,units,expected_end_at)
        VALUES(1,10,1,1,1,1,clock_timestamp()+interval '1 hour');
      INSERT INTO queue_ticket_segments(ticket_id,queue_day_id,priority_band) VALUES(1,1,'normal');
      INSERT INTO bookings(id,queue_ticket_id,status) VALUES(1,1,'completed')`);
  }
  try {
    await pool.query(`CREATE SCHEMA ${schema};
      CREATE FUNCTION set_updated_at() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=NOW(); RETURN NEW; END; $$;
      CREATE TABLE users(id BIGINT PRIMARY KEY,roles TEXT[],deletion_requested_at TIMESTAMPTZ,platform_access_suspended_at TIMESTAMPTZ);
      CREATE TABLE tenants(id BIGINT PRIMARY KEY,is_active BOOLEAN);
      CREATE TABLE tenant_memberships(id BIGINT PRIMARY KEY,user_id BIGINT REFERENCES users(id),tenant_id BIGINT REFERENCES tenants(id),role TEXT,is_active BOOLEAN);
      CREATE TABLE store_locations(id BIGINT PRIMARY KEY,tenant_id BIGINT REFERENCES tenants(id),is_active BOOLEAN,timezone TEXT DEFAULT 'Asia/Manila',UNIQUE(id,tenant_id));
      CREATE TABLE store_hours(id BIGSERIAL PRIMARY KEY,location_id BIGINT REFERENCES store_locations(id),weekday INTEGER,opens_at TIME,closes_at TIME,is_closed BOOLEAN,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE tenant_membership_locations(tenant_membership_id BIGINT REFERENCES tenant_memberships(id),location_id BIGINT REFERENCES store_locations(id));
      CREATE TABLE service_counters(id BIGINT PRIMARY KEY,tenant_id BIGINT REFERENCES tenants(id),location_id BIGINT REFERENCES store_locations(id),is_active BOOLEAN);
      CREATE TABLE service_counter_assignments(user_id BIGINT REFERENCES users(id),counter_id BIGINT REFERENCES service_counters(id));
      CREATE TABLE vendor_services(id BIGINT PRIMARY KEY,tenant_id BIGINT,name TEXT,is_active BOOLEAN,UNIQUE(id,tenant_id));
      CREATE TABLE location_services(location_id BIGINT,service_id BIGINT,tenant_id BIGINT,is_active BOOLEAN,UNIQUE(location_id,service_id));
      CREATE TABLE booking_bundle_items(id BIGINT PRIMARY KEY,booking_id BIGINT,tenant_id BIGINT,location_id BIGINT);
      CREATE TABLE tickets(id BIGINT PRIMARY KEY,tenant_id BIGINT,location_id BIGINT,status TEXT,current_queue_day_id BIGINT,
        carry_over_consumed BOOLEAN DEFAULT FALSE,notify_by_email BOOLEAN DEFAULT FALSE,user_id BIGINT,status_reason TEXT,
        pending_carry_over_since TIMESTAMPTZ,carry_over_expires_at TIMESTAMPTZ,unserved_at TIMESTAMPTZ,terminal_at TIMESTAMPTZ,updated_at TIMESTAMPTZ,service_started_at TIMESTAMPTZ,service_ended_at TIMESTAMPTZ,ticket_number TEXT,sequence INTEGER,date_key TEXT,queue_date_key TEXT,carried_over_at TIMESTAMPTZ,carry_over_count INTEGER DEFAULT 0,service_priority_band TEXT,UNIQUE(id,tenant_id,location_id));
      CREATE TABLE queue_stage_attempts(id UUID PRIMARY KEY,ticket_id BIGINT,tenant_id BIGINT,location_id BIGINT,revision BIGINT,station_queue_sequence BIGINT,station_waiting_at TIMESTAMPTZ,station_queue_date_key TEXT,arrived_at TIMESTAMPTZ,arrival_contract_version INTEGER,state TEXT,started_at TIMESTAMPTZ);
      CREATE TABLE ticket_service_plans(ticket_id BIGINT PRIMARY KEY,stage_attempt_id UUID,workflow_mode TEXT,ticket_revision BIGINT);
      CREATE TABLE bookings(id BIGINT PRIMARY KEY,tenant_id BIGINT,location_id BIGINT,queue_ticket_id BIGINT,status TEXT,fulfillment_outcome_reason TEXT,
        refund_eligible BOOLEAN,fulfillment_resolved_at TIMESTAMPTZ,updated_at TIMESTAMPTZ);
      CREATE TABLE queue_ticket_segments(ticket_id BIGINT,queue_day_id BIGINT,priority_band TEXT,ended_at TIMESTAMPTZ,segment_outcome TEXT,outcome_reason TEXT,display_number TEXT,sequence INTEGER,UNIQUE(ticket_id,queue_day_id));
      CREATE TABLE queue_day_closures(id BIGINT PRIMARY KEY); CREATE TABLE queue_day_pauses(id BIGINT PRIMARY KEY);
      CREATE TABLE queue_events(id BIGSERIAL PRIMARY KEY,ticket_id BIGINT REFERENCES tickets(id),tenant_id BIGINT REFERENCES tenants(id),
        location_id BIGINT REFERENCES store_locations(id),queue_date_key TEXT,event_type TEXT,from_status TEXT,to_status TEXT,
        actor_user_id BIGINT REFERENCES users(id),actor_role TEXT,source TEXT,metadata JSONB,created_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE notification_deliveries(id BIGINT PRIMARY KEY,channel TEXT)`);
    for (const migration of ['20260731_01_add_queue_day_lifecycle_foundation.sql',
      '20260731_03_expand_queue_events_and_add_outbox.sql', '20261003_add_resource_capacity_foundation.sql',
      '20261007_add_resource_ledger_foundation.sql']) {
      await pool.query(fs.readFileSync(path.resolve(__dirname, '../../database/migrations', migration), 'utf8'));
    }
    await pool.query('ALTER TABLE resource_ledger_reservations ADD COLUMN ticket_id BIGINT');
    async function pendingCarryOver() {
      await history();
      await pool.query("UPDATE tickets SET status='pending_carry_over',current_queue_day_id=NULL,carry_over_expires_at=clock_timestamp()+interval '1 hour' WHERE id=1; DELETE FROM queue_ticket_segments");
    }
    await t.test('concurrent opening activates carry-over once with one revision and retains occupancy/timing', async () => {
      await reset('open'); await pendingCarryOver();
      const timing = (await pool.query('SELECT service_started_at,service_ended_at FROM tickets')).rows;
      await pool.query("INSERT INTO tickets(id,tenant_id,location_id,status,carry_over_expires_at) VALUES(2,1,10,'pending_carry_over',clock_timestamp()-interval '1 second')");
      const results = await Promise.all([run('open', { expectedVersion: 1 }), run('open', { expectedVersion: 1 })]);
      assert.equal(results.filter(result => result.idempotent).length, 1);
      assert.equal(results.reduce((total, result) => total + result.activatedCarryOverCount, 0), 1);
      assert.equal((await day()).version, 2); assert.equal(await revision(), '2');
      assert.deepEqual((await pool.query('SELECT status,carry_over_count FROM tickets ORDER BY id')).rows,
        [{ status: 'waiting', carry_over_count: 1 }, { status: 'pending_carry_over', carry_over_count: 0 }]);
      assert.equal(await count('queue_ticket_segments'), 1); assert.equal(await count('queue_events'), 2);
      assert.equal((await pool.query("SELECT actor_role FROM queue_events WHERE event_type='queue_day_opened'")).rows[0].actor_role, 'owner');
      assert.deepEqual((await pool.query('SELECT service_started_at,service_ended_at FROM tickets WHERE id=1')).rows, timing);
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
    });
    await t.test('opening rolls prior-day closure, new opening and carry-over activation back on segment failure', async () => {
      await reset('open'); await pendingCarryOver();
      await pool.query(`INSERT INTO queue_days(id,tenant_id,location_id,business_date,state,intake_mode,timezone_snapshot,
        initial_closes_at,current_closes_at,opened_at) VALUES(2,1,10,(clock_timestamp() AT TIME ZONE 'Asia/Manila')::date-1,'open','accepting','Asia/Manila',
          clock_timestamp()-interval '1 day',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 day');
        INSERT INTO tickets(id,tenant_id,location_id,status,current_queue_day_id) VALUES(2,1,10,'called',2);
        INSERT INTO bookings(id,queue_ticket_id,status) VALUES(2,2,'confirmed')`);
      const before = (await pool.query('SELECT * FROM queue_days ORDER BY id')).rows;
      const tickets = (await pool.query('SELECT * FROM tickets ORDER BY id')).rows;
      failure = 'INSERT INTO queue_ticket_segments';
      await assert.rejects(run('open'), /injected write failure/); failure = null;
      assert.deepEqual((await pool.query('SELECT * FROM queue_days ORDER BY id')).rows, before);
      assert.deepEqual((await pool.query('SELECT * FROM tickets ORDER BY id')).rows, tickets);
      assert.equal((await pool.query('SELECT status FROM bookings WHERE id=2')).rows[0].status, 'confirmed');
      assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
      assert.equal(await count('queue_notification_outbox'), 1);
      await run('open');
      assert.equal((await pool.query('SELECT state FROM queue_days WHERE id=2')).rows[0].state, 'closed');
      assert.equal((await day()).state, 'open'); assert.equal(await revision(), '2');
      assert.equal((await pool.query('SELECT status FROM bookings WHERE id=2')).rows[0].status, 'unfulfilled');
    });
    await t.test('opening uses current timezone and database time rather than caller snapshots', async () => {
      await reset('open'); await pool.query("UPDATE store_locations SET timezone='UTC' WHERE id=10");
      const result = await run('open', { now: new Date('1980-01-01'), expectedVersion: 1 }, { ...location, timezone: 'invalid-stale-zone' });
      assert.equal(result.queueDay.timezone, 'UTC');
      assert.ok(new Date(result.queueDay.currentClosesAt) > new Date());
    });
    await t.test('opening rereads hours changed during branch contention and rejects outside hours without changes', async () => {
      await reset('open'); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
        pending = run('open'); const denied = assert.rejects(pending, { code: 'QUEUE_OUTSIDE_EFFECTIVE_HOURS' });
        await waitForLock('FROM store_locations'); await blocker.query('UPDATE store_hours SET is_closed=TRUE');
        await blocker.query('COMMIT'); await denied;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'unopened'); assert.equal(await revision(), undefined);
    });
    await t.test('opening cannot activate a carry-over ticket that expires while its row lock waits', async () => {
      await reset('open'); await pendingCarryOver(); const blocker = await pool.connect(); let pending;
      try {
        await pool.query("UPDATE tickets SET carry_over_expires_at=clock_timestamp()+interval '250 milliseconds' WHERE id=1");
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM tickets WHERE id=1 FOR UPDATE');
        pending = run('open'); pending.catch(() => {}); await waitForLock('FROM tickets');
        await blocker.query('SELECT pg_sleep(0.3)'); await blocker.query('COMMIT');
        assert.equal((await pending).activatedCarryOverCount, 0);
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await pool.query('SELECT status FROM tickets')).rows[0].status, 'pending_carry_over');
      assert.equal(await count('queue_ticket_segments'), 0); assert.equal(await revision(), '2');
    });
    await t.test('late initial opening update cannot use an interval that expired during a row lock wait', async () => {
      await reset('open'); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM queue_days WHERE id=1 FOR UPDATE');
        const interval = { timezone: 'UTC', effectiveOpensAt: new Date(Date.now()-1000),
          effectiveClosesAt: new Date(Date.now()+250), actorUserId: '1' };
        pending = database.withTransaction(async client => {
          const repository = require('../src/repositories/queueDays');
          await repository.findById('1', { client, forUpdate: true });
          return repository.transitionOpen('1', interval, { client });
        });
        await waitForLock('FROM queue_days'); await blocker.query('SELECT pg_sleep(0.3)');
        await blocker.query('COMMIT'); assert.equal(await pending, null);
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'unopened');
    });
    await t.test('opening rejects stale versions and already-closed days without a revision', async () => {
      await reset('open'); await assert.rejects(run('open', { expectedVersion: 99 }), { code: 'QUEUE_STATE_CHANGED' });
      assert.equal((await day()).state, 'unopened'); assert.equal(await revision(), undefined);
      await reset('reopen'); await assert.rejects(run('open'), { code: 'QUEUE_DAY_CLOSED' });
      assert.equal(await count('queue_events'), 0); assert.equal(await revision(), undefined);
    });
    await t.test('pause/resume commit one event and revision per transition; duplicates remain idempotent', async () => {
      await reset(); await history();
      const result = await Promise.all([run('pause', { expectedVersion: 1 }), run('pause', { expectedVersion: 1 })]);
      assert.equal(result.filter(r => r.idempotent).length, 1);
      assert.equal((await day()).version, 2); assert.equal(await revision(), '2'); assert.equal(await count('queue_events'), 1);
      await assert.rejects(run('resume', { expectedVersion: 1 }), { code: 'QUEUE_STATE_CHANGED' });
      await run('resume', { expectedVersion: 2 });
      assert.equal((await day()).version, 3); assert.equal(await revision(), '3');
      assert.equal((await day()).intake_mode, 'accepting');
      assert.equal((await pool.query('SELECT actor_role FROM queue_events LIMIT 1')).rows[0].actor_role, 'owner');
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
      assert.equal(await count('resource_ledger_commands'), 0);
    });
    await t.test('competing extensions commit one 30-minute extension, event, outbox and revision', async () => {
      await reset('extend'); await history(); const before = await day();
      const results = await Promise.allSettled([run('extend', { expectedVersion: 1 }), run('extend', { expectedVersion: 1 })]);
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(results.find(r => r.status === 'rejected').reason.code, 'QUEUE_STATE_CHANGED');
      const after = await day(); assert.equal(after.current_closes_at - before.current_closes_at, 30 * 60 * 1000);
      assert.equal(after.version, 2); assert.equal(after.deadline_version, 2); assert.equal(await revision(), '2');
      assert.equal(await count('queue_day_extensions'), 1); assert.equal(await count('queue_events'), 1);
      assert.deepEqual((await pool.query('SELECT template_name,status FROM queue_notification_outbox ORDER BY id')).rows,
        [{ template_name: 'queue_closing_15m', status: 'obsolete' }, { template_name: 'queue_extended', status: 'pending' }]);
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
    });
    for (const action of actions) await t.test(`${action} denies current invalid access, scope, mode and activity without changes`, async () => {
      for (const [sql, statusCode] of [
        ['UPDATE tenant_memberships SET is_active=FALSE WHERE id=1', 403],
        ['UPDATE users SET deletion_requested_at=NOW() WHERE id=1', 403],
        ['UPDATE users SET platform_access_suspended_at=NOW() WHERE id=1', 403],
        ["UPDATE tenant_memberships SET role='viewer' WHERE id=1", 403],
        ['UPDATE tenants SET is_active=FALSE WHERE id=1', 409],
        ['UPDATE store_locations SET is_active=FALSE WHERE id=10', 409],
        ["UPDATE store_locations SET queue_lifecycle_mode='legacy' WHERE id=10", 409]
      ]) {
        await reset(action); await pool.query(sql); await assert.rejects(run(action), { statusCode });
        assert.equal((await day()).version, 1); assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
      }
      await reset(action);
      await assert.rejects(run(action, { actorUserId: '2' }), { statusCode: 403 });
      await assert.rejects(run(action, { actorUserId: undefined }), { statusCode: 403 });
      await assert.rejects(run(action, { actorUserId: '9007199254740993' }), { statusCode: 400 });
      await assert.rejects(run(action, {}, { _id: '20' }), { statusCode: 404 });
      assert.equal(await revision(), undefined);
    });
    for (const action of actions.filter(action => action !== 'reopen')) for (const kind of ['explicit', 'counter']) await t.test(`${action} holds accepted ${kind} staff grants, scope and mode through commit`, async () => {
      await reset(action);
      await pool.query(kind === 'explicit' ? 'INSERT INTO tenant_membership_locations VALUES(2,10)' :
        'INSERT INTO service_counters VALUES(1,1,10,TRUE); INSERT INTO service_counter_assignments VALUES(2,1)');
      const held = hold(); const pending = run(action, { actorUserId: '2' }); pending.catch(() => {});
      try {
        await Promise.race([held.entered, pending.then(() => assert.fail('event barrier missing'))]);
        for (const query of ['SELECT id FROM store_locations WHERE id=10 FOR UPDATE NOWAIT',
          'SELECT id FROM tenants WHERE id=1 FOR UPDATE NOWAIT', 'SELECT id FROM users WHERE id=2 FOR UPDATE NOWAIT',
          'SELECT id FROM tenant_memberships WHERE id=2 FOR UPDATE NOWAIT', kind === 'explicit'
            ? 'SELECT location_id FROM tenant_membership_locations WHERE tenant_membership_id=2 FOR UPDATE NOWAIT'
            : 'SELECT id FROM service_counters WHERE id=1 FOR UPDATE NOWAIT']) await assert.rejects(pool.query(query), { code: '55P03' });
      } finally { held.release(); await pending.catch(() => {}); }
      await pending; assert.equal(await revision(), '2');
      assert.equal((await pool.query('SELECT actor_role FROM queue_events LIMIT 1')).rows[0].actor_role, 'staff');
    });
    for (const action of actions) await t.test(`${action} waits behind tenant-first revocation while its branch FK insert can commit`, async () => {
      await reset(action); const revoker = await pool.connect(); let pending;
      try {
        await revoker.query('BEGIN'); await revoker.query('SELECT id FROM tenants WHERE id=1 FOR UPDATE');
        pending = run(action); const denied = assert.rejects(pending, { statusCode: 403 });
        await waitForLock('FROM tenants');
        await revoker.query('UPDATE tenant_memberships SET is_active=FALSE WHERE id=1');
        await revoker.query("SET LOCAL lock_timeout='2s'");
        await revoker.query('INSERT INTO tenant_membership_locations VALUES(1,10)');
        await revoker.query('COMMIT'); await denied;
      } finally { await revoker.query('ROLLBACK'); revoker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
    });
    await t.test('reopen requires owner/admin permission even with current staff branch or counter grants', async () => {
      for (const kind of ['explicit', 'counter']) {
        await reset('reopen');
        await pool.query(kind === 'explicit' ? 'INSERT INTO tenant_membership_locations VALUES(2,10)' :
          'INSERT INTO service_counters VALUES(1,1,10,TRUE); INSERT INTO service_counter_assignments VALUES(2,1)');
        await assert.rejects(run('reopen', { actorUserId: '2' }), { statusCode: 403 });
        assert.equal((await day()).state, 'closed'); assert.equal(await revision(), undefined);
      }
      await reset('reopen'); await pool.query("UPDATE tenant_memberships SET role='admin' WHERE id=1");
      await run('reopen'); assert.equal(await revision(), '2');
      assert.equal((await pool.query('SELECT actor_role FROM queue_events LIMIT 1')).rows[0].actor_role, 'admin');
    });
    await t.test('reopen rejects demotion to assigned staff committed while waiting for the branch', async () => {
      await reset('reopen'); await pool.query('INSERT INTO tenant_membership_locations VALUES(1,10)');
      const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
        pending = run('reopen'); const denied = assert.rejects(pending, { statusCode: 403 });
        await waitForLock('FROM store_locations');
        await blocker.query("UPDATE tenant_memberships SET role='staff' WHERE id=1");
        await blocker.query('COMMIT'); await denied;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'closed'); assert.equal(await count('queue_events'), 0); assert.equal(await revision(), undefined);
    });
    await t.test('manual close and reopen commit one revision each, preserve occupancy and do not resurrect ticket outcomes', async () => {
      await reset(); await history();
      const timing = (await pool.query('SELECT service_started_at,service_ended_at FROM tickets')).rows;
      const results = await Promise.all([run('close', { expectedVersion: 1 }), run('close', { expectedVersion: 1 })]);
      assert.equal(results.filter(result => result.idempotent).length, 1);
      assert.equal((await day()).state, 'closed'); assert.equal((await day()).version, 2);
      assert.equal(await revision(), '2');
      const outcomes = (await pool.query('SELECT * FROM tickets ORDER BY id')).rows;
      assert.equal(outcomes[0].status, 'unserved');
      assert.equal((await pool.query('SELECT status FROM bookings')).rows[0].status, 'completed');
      const reopened = await Promise.allSettled([run('reopen', { expectedVersion: 2 }), run('reopen', { expectedVersion: 2 })]);
      assert.equal(reopened.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(reopened.find(result => result.status === 'rejected').reason.code, 'QUEUE_DAY_UNOPENED');
      assert.equal((await day()).state, 'open'); assert.equal((await day()).version, 3); assert.equal(await revision(), '3');
      assert.deepEqual((await pool.query('SELECT * FROM tickets ORDER BY id')).rows, outcomes);
      assert.deepEqual((await pool.query('SELECT service_started_at,service_ended_at FROM tickets')).rows, timing);
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
      assert.deepEqual((await pool.query('SELECT event_type,actor_role FROM queue_events WHERE ticket_id IS NULL ORDER BY id')).rows,
        [{ event_type: 'queue_day_closed', actor_role: 'owner' }, { event_type: 'queue_day_reopened', actor_role: 'owner' }]);
      assert.deepEqual((await pool.query('SELECT template_name,status FROM queue_notification_outbox ORDER BY id')).rows,
        [{ template_name: 'queue_closing_15m', status: 'obsolete' }, { template_name: 'ticket_unserved', status: 'pending' },
          { template_name: 'queue_closed', status: 'pending' },
          { template_name: 'queue_reopened', status: 'pending' }]);
      assert.equal(await count('resource_ledger_commands'), 0);
    });
    await t.test('manual closure retains waiting/carry-over/skipped policy and resolves only nonterminal linked bookings', async () => {
      await reset();
      await pool.query(`INSERT INTO tickets(id,tenant_id,location_id,status,current_queue_day_id,carry_over_consumed)
        VALUES(1,1,10,'waiting',1,FALSE),(2,1,10,'waiting',1,TRUE),(3,1,10,'skipped',1,FALSE),(4,1,10,'called',1,FALSE);
        INSERT INTO queue_ticket_segments(ticket_id,queue_day_id,priority_band) VALUES(1,1,'normal'),(2,1,'carry_over'),(3,1,'normal'),(4,1,'normal');
        INSERT INTO bookings(id,queue_ticket_id,status) VALUES(1,1,'confirmed'),(2,2,'confirmed'),(3,3,'confirmed'),(4,4,'confirmed')`);
      const result = await run('close');
      assert.deepEqual(result.outcomes, { pendingCarryOver: 1, expired: 1, unserved: 1, skipped: 1 });
      assert.deepEqual((await pool.query('SELECT status,current_queue_day_id FROM tickets ORDER BY id')).rows,
        ['pending_carry_over', 'expired', 'skipped', 'unserved'].map(status => ({ status, current_queue_day_id: null })));
      assert.deepEqual((await pool.query('SELECT status FROM bookings ORDER BY id')).rows.map(row => row.status),
        ['confirmed', 'unfulfilled', 'missed', 'unfulfilled']);
      assert.equal(await revision(), '2');
    });
    for (const action of ['close', 'reopen']) await t.test(`${action} stale version and outbox failures roll all closure effects back`, async () => {
      await reset(action); await history();
      const before = await day(); const tickets = (await pool.query('SELECT * FROM tickets')).rows;
      const bookings = (await pool.query('SELECT * FROM bookings')).rows;
      const segments = (await pool.query('SELECT * FROM queue_ticket_segments')).rows;
      await assert.rejects(run(action, { expectedVersion: 99 }), { code: 'QUEUE_STATE_CHANGED' });
      failure = 'INSERT INTO queue_notification_outbox';
      await assert.rejects(run(action), /injected write failure/); failure = null;
      assert.deepEqual(await day(), before); assert.equal(await revision(), undefined);
      assert.deepEqual((await pool.query('SELECT * FROM tickets')).rows, tickets);
      assert.deepEqual((await pool.query('SELECT * FROM bookings')).rows, bookings);
      assert.deepEqual((await pool.query('SELECT * FROM queue_ticket_segments')).rows, segments);
      assert.equal(await count('queue_events'), 0);
      assert.equal((await pool.query('SELECT status FROM queue_notification_outbox')).rows[0].status, 'pending');
    });
    await t.test('duplicate manual close still checks current authorization before idempotency', async () => {
      await reset(); await run('close');
      await pool.query('UPDATE tenant_memberships SET is_active=FALSE WHERE id=1');
      await assert.rejects(run('close'), { statusCode: 403 }); assert.equal(await revision(), '2');
    });
    await t.test('vendor queue service close/reopen reject missing actors through the enforced boundary', async () => {
      const queue = loadModuleWithMocks(require.resolve('../src/services/queueService'), {
        '../config/db': database, './queueDayLifecycleService': service,
        './queueSnapshotHelpers': { resolveLocation: async () => location }
      });
      for (const [action, method] of [['close', 'closeQueueDay'], ['reopen', 'reopenQueueDay'], ['open', 'openQueueDay']]) {
        await reset(action);
        await assert.rejects(queue[method](tenant, { location }), { code: 'QUEUE_AUTHORIZATION_REQUIRED' });
        assert.equal((await day()).version, 1); assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
      }
    });
    await t.test('trusted request reconciliation commits a closure revision without releasing occupancy', async () => {
      await reset(); await history();
      await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
      await service.closeQueueDay(tenant, location);
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
    });
    await t.test('mode change committed during a branch lock wait rejects the stale enforced request', async () => {
      await reset(); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
        pending = run('pause'); const denied = assert.rejects(pending, { code: 'QUEUE_LIFECYCLE_NOT_ENFORCED' });
        await waitForLock('FROM store_locations'); await blocker.query("UPDATE store_locations SET queue_lifecycle_mode='legacy' WHERE id=10");
        await blocker.query('COMMIT'); await denied;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal(await revision(), undefined);
    });
    for (const action of actions) await t.test(`${action} post-write failure rolls day, history, outbox and scope back`, async () => {
      await reset(action); const before = await day(); failure = 'INSERT INTO queue_events';
      await assert.rejects(run(action), /injected write failure/); failure = null;
      assert.deepEqual(await day(), before); assert.equal(await revision(), undefined);
      assert.equal(await count('queue_events'), 0); assert.equal(await count('queue_day_extensions'), 0);
      assert.equal((await pool.query('SELECT status FROM queue_notification_outbox')).rows[0].status, 'pending');
    });
    for (const action of ['extend', 'open']) await t.test(`${action} outbox failure rolls day, history, warning, event and revision back`, async () => {
      await reset(action); const before = await day(); failure = 'INSERT INTO queue_notification_outbox';
      await assert.rejects(run(action), /injected write failure/); failure = null;
      assert.deepEqual(await day(), before); assert.equal(await revision(), undefined);
      assert.equal(await count('queue_events'), 0); assert.equal(await count('queue_day_extensions'), 0);
      assert.equal((await pool.query('SELECT status FROM queue_notification_outbox')).rows[0].status, 'pending');
    });
    for (const action of ['extend', 'reopen']) await t.test(`${action} cannot use transaction-start time after waiting past the deadline`, async () => {
      await reset(action); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
        await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()+interval '250 milliseconds' WHERE id=1");
        pending = run(action); const denied = assert.rejects(pending, { code: 'QUEUE_STATE_CHANGED' });
        await waitForLock('FROM store_locations'); await blocker.query('SELECT pg_sleep(0.3)');
        await blocker.query('COMMIT'); await denied;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal(await count('queue_day_extensions'), 0); assert.equal(await revision(), undefined);
    });
    await t.test('overdue intake reconciles once and commits a revision before rejecting; occupancy and terminal booking remain', async () => {
      await reset(); await history();
      await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
      await assert.rejects(run('pause'), { code: 'QUEUE_DAY_OVERDUE' });
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
      assert.equal((await pool.query('SELECT status FROM tickets')).rows[0].status, 'unserved');
      assert.equal((await pool.query('SELECT status FROM bookings')).rows[0].status, 'completed');
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_paused'")).rows[0].n, 0);
      await assert.rejects(run('pause'), { code: 'QUEUE_DAY_UNOPENED' }); assert.equal(await revision(), '2');
    });
    await t.test('overdue reconciliation event failure rolls closure, ticket outcomes and revision back', async () => {
      await reset(); await history(); await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
      failure = 'INSERT INTO queue_events'; await assert.rejects(run('pause'), /injected write failure/); failure = null;
      assert.equal((await day()).state, 'open'); assert.equal(await revision(), undefined);
      assert.equal((await pool.query('SELECT status FROM tickets')).rows[0].status, 'called');
      assert.equal(await count('queue_events'), 0);
    });
    async function overdue() {
      await reset(); await history();
      await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
    }
    async function withHostClock(instant, callback) {
      const ActualDate = Date;
      globalThis.Date = class extends ActualDate {
        constructor(...args) { super(...(args.length ? args : [instant])); }
      };
      try { return await callback(); } finally { globalThis.Date = ActualDate; }
    }
    await t.test('caller-owned intake ignores caller time and application clock skew without writing closure', async () => {
      await reset();
      await withHostClock('2100-01-01', () => database.withTransaction(async client => {
        const result = await service.assertIntakeOpen(tenant, location, { client, now: new Date('2100-01-01') });
        assert.equal(result.state, 'open');
      }));
      await overdue();
      await withHostClock('1980-01-01', () => assert.rejects(database.withTransaction(client =>
        service.assertIntakeOpen(tenant, location, { client, now: new Date(0) })), { code: 'QUEUE_DAY_OVERDUE' }));
      assert.equal((await day()).state, 'open'); assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
    });
    await t.test('caller-owned intake reads wall-clock after a Queue Day lock wait', async () => {
      await reset(); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM queue_days WHERE id=1 FOR UPDATE');
        pending = database.withTransaction(client => service.assertIntakeOpen(tenant, location, { client, now: new Date(0) }));
        const denied = assert.rejects(pending, { code: 'QUEUE_DAY_OVERDUE' }); await waitForLock('FROM queue_days');
        await blocker.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
        await blocker.query('COMMIT'); await denied;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'open'); assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
    });
    await t.test('vendor intake uses database deadlines despite application clock skew', async () => {
      await reset();
      await withHostClock('2100-01-01', () => run('pause'));
      assert.equal((await day()).state, 'open'); assert.equal((await day()).intake_mode, 'paused'); assert.equal(await revision(), '2');
      await overdue();
      await withHostClock('1980-01-01', () => assert.rejects(run('pause'), { code: 'QUEUE_DAY_OVERDUE' }));
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
    });
    await t.test('snapshot and standalone intake contenders commit one closure before intake rejects', async () => {
      await overdue();
      const result = await Promise.allSettled([service.closeQueueDay(tenant, location), service.assertIntakeOpen(tenant, location, { now: new Date(0) })]);
      assert.equal(result[0].status, 'fulfilled'); assert.equal(result[1].status, 'rejected');
      assert.ok(['QUEUE_DAY_OVERDUE', 'QUEUE_DAY_UNOPENED'].includes(result[1].reason.code));
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 1);
    });
    await t.test('request reconciliation uses current deadlines after branch and day lock waits', async () => {
      for (const method of ['closeQueueDay', 'assertIntakeOpen']) for (const lock of ['store_locations', 'queue_days']) {
        await overdue(); const blocker = await pool.connect(); let pending;
        try {
          await blocker.query('BEGIN'); await blocker.query(`SELECT id FROM ${lock} WHERE id=${lock === 'queue_days' ? 1 : 10} FOR UPDATE`);
          pending = service[method](tenant, location, { now: new Date(0) }); pending.catch(() => {});
          await waitForLock(`FROM ${lock}`);
          await blocker.query("UPDATE queue_days SET current_closes_at=clock_timestamp()+interval '1 hour' WHERE id=1");
          await blocker.query('COMMIT'); await pending;
        } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
        assert.equal((await day()).state, 'open'); assert.equal(await revision(), '1'); assert.equal(await count('queue_events'), 0);
      }
    });
    await t.test('standalone intake ignores caller time and evaluates expiry after day locks', async () => {
      await reset(); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM queue_days WHERE id=1 FOR UPDATE');
        pending = service.assertIntakeOpen(tenant, location, { now: new Date('2100-01-01') });
        const denied = assert.rejects(pending, { code: 'QUEUE_DAY_OVERDUE' }); await waitForLock('FROM queue_days');
        await blocker.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
        await blocker.query('COMMIT'); await denied;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
    });
    await t.test('request maintenance permits inactive scope but rejects changed lifecycle mode', async () => {
      for (const method of ['closeQueueDay', 'assertIntakeOpen']) {
        await overdue(); await pool.query('UPDATE tenants SET is_active=FALSE; UPDATE store_locations SET is_active=FALSE; UPDATE tenant_memberships SET is_active=FALSE');
        if (method === 'assertIntakeOpen') await assert.rejects(service[method](tenant, location), { code: 'QUEUE_DAY_OVERDUE' });
        else await service[method](tenant, location);
        assert.equal(await revision(), '2');
        await overdue(); const blocker = await pool.connect(); let pending;
        try {
          await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
          pending = service[method](tenant, location); const denied = assert.rejects(pending, { code: 'QUEUE_LIFECYCLE_NOT_ENFORCED' });
          await waitForLock('FROM store_locations'); await blocker.query("UPDATE store_locations SET queue_lifecycle_mode='legacy' WHERE id=10");
          await blocker.query('COMMIT'); await denied;
        } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
        assert.equal((await day()).state, 'open'); assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
      }
    });
    await t.test('request failures roll back closure outcomes outbox and revision together', async () => {
      for (const method of ['closeQueueDay', 'assertIntakeOpen']) for (const table of ['queue_events', 'queue_notification_outbox']) {
        await overdue(); failure = `INSERT INTO ${table}`;
        await assert.rejects(service[method](tenant, location), method === 'assertIntakeOpen' ? { code: 'QUEUE_RECONCILIATION_UNAVAILABLE' } : /injected write failure/);
        failure = null; assert.equal((await day()).state, 'open'); assert.equal(await revision(), undefined);
        assert.equal((await pool.query('SELECT status FROM tickets')).rows[0].status, 'called');
        assert.equal(await count('queue_events'), 0);
        assert.equal((await pool.query("SELECT status FROM queue_notification_outbox WHERE idempotency_key='old-warning'")).rows[0].status, 'pending');
      }
    });
    await t.test('request maintenance fails closed for unsafe or mismatched scopes and unsafe days', async () => {
      for (const method of ['closeQueueDay', 'assertIntakeOpen']) {
        await overdue(); await assert.rejects(service[method]({ _id: '9007199254740993' }, location), { code: 'QUEUE_IDENTITY_INVALID' });
        await assert.rejects(service[method](tenant, { _id: '20' }));
        await pool.query(`UPDATE queue_days SET state='closed',intake_mode=NULL WHERE id=1;
          INSERT INTO queue_days(id,tenant_id,location_id,business_date,state,intake_mode,timezone_snapshot,current_closes_at)
          VALUES(9007199254740993,1,10,(SELECT business_date+1 FROM queue_days WHERE id=1),'open','accepting','Asia/Manila',clock_timestamp()-interval '1 second')`);
        await assert.rejects(service[method](tenant, location), { code: 'QUEUE_IDENTITY_INVALID' });
        assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
      }
    });
    await t.test('competing scheduled and Platform retries close once and retain occupancy and timing', async () => {
      await overdue();
      const timing = (await pool.query('SELECT service_started_at,service_ended_at FROM tickets')).rows;
      let notifications = 0;
      const [batch, retry] = await Promise.all([service.reconcileDueQueueDays(50, { onTransition: async () => { notifications += 1; } }), service.reconcileQueueDayById('1')]);
      assert.equal(batch + Number(!retry.idempotent), 1); assert.equal(notifications, batch);
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
      assert.equal((await service.reconcileQueueDayById('1')).idempotent, true);
      assert.equal(await service.reconcileDueQueueDays(), 0); assert.equal(await revision(), '2');
      assert.deepEqual((await pool.query('SELECT service_started_at,service_ended_at FROM tickets')).rows, timing);
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
      assert.equal((await pool.query('SELECT status FROM bookings')).rows[0].status, 'completed');
    });
    await t.test('overdue maintenance needs no actor or active business but still holds branch and tenant through commit', async () => {
      await overdue(); await pool.query('UPDATE tenants SET is_active=FALSE; UPDATE store_locations SET is_active=FALSE; UPDATE tenant_memberships SET is_active=FALSE');
      const held = hold(); const pending = service.reconcileQueueDayById('1'); pending.catch(() => {});
      try {
        await Promise.race([held.entered, pending.then(() => assert.fail('event barrier missing'))]);
        for (const table of ['store_locations', 'tenants']) await assert.rejects(pool.query(`SELECT id FROM ${table} WHERE id=${table === 'tenants' ? 1 : 10} FOR UPDATE NOWAIT`), { code: '55P03' });
      } finally { held.release(); await pending.catch(() => {}); }
      await pending; assert.equal(await revision(), '2');
    });
    for (const method of ['retry', 'scheduled']) await t.test(`${method} rereads extended deadlines after branch contention`, async () => {
      await overdue(); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
        pending = method === 'retry' ? service.reconcileQueueDayById('1') : service.reconcileDueQueueDays();
        const verified = method === 'retry' ? assert.rejects(pending, { code: 'QUEUE_STATE_CHANGED' }) : pending.then(value => assert.equal(value, 0));
        await waitForLock('FROM store_locations');
        await blocker.query("UPDATE queue_days SET current_closes_at=clock_timestamp()+interval '10 minutes' WHERE id=1");
        await blocker.query('COMMIT'); await verified;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'open'); assert.equal(await count('queue_events'), 0);
      assert.ok([undefined, '1'].includes(await revision()));
    });
    await t.test('scheduled stale mode skips; an explicit retry rejects without closing', async () => {
      await overdue(); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
        pending = service.reconcileDueQueueDays(); await waitForLock('FROM store_locations');
        await blocker.query("UPDATE store_locations SET queue_lifecycle_mode='legacy' WHERE id=10");
        await blocker.query('COMMIT'); assert.equal(await pending, 0);
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      await assert.rejects(service.reconcileQueueDayById('1'), { code: 'QUEUE_STATE_CHANGED' });
      assert.equal((await day()).state, 'open'); assert.equal(await count('queue_events'), 0); assert.equal(await revision(), '1');
    });
    for (const statement of ['INSERT INTO queue_events', 'INSERT INTO queue_notification_outbox']) await t.test(`retry rollback after ${statement} retains day, ticket, booking and segment effects`, async () => {
      await overdue(); const before = await day();
      const tickets = (await pool.query('SELECT * FROM tickets')).rows;
      const segments = (await pool.query('SELECT * FROM queue_ticket_segments')).rows;
      failure = statement;
      await assert.rejects(service.reconcileQueueDayById('1'), /injected write failure/); failure = null;
      assert.deepEqual(await day(), before); assert.equal(await revision(), undefined);
      assert.deepEqual((await pool.query('SELECT * FROM tickets')).rows, tickets);
      assert.deepEqual((await pool.query('SELECT * FROM queue_ticket_segments')).rows, segments);
      assert.equal((await pool.query('SELECT status FROM bookings')).rows[0].status, 'completed');
      assert.equal(await count('queue_events'), 0); assert.equal(await count('queue_notification_outbox'), 1);
    });
    await t.test('scheduled failure retains separate diagnostics and a later retry commits a revision', async () => {
      await overdue(); failure = 'INSERT INTO queue_events'; failOnce = true;
      assert.equal(await service.reconcileDueQueueDays(), 0);
      assert.equal((await day()).state, 'open'); assert.equal((await day()).reconciliation_attempt_count, 1);
      assert.equal(await revision(), '1');
      assert.deepEqual((await pool.query('SELECT event_type FROM queue_events')).rows, [{ event_type: 'queue_day_reconciliation_failed' }]);
      await service.reconcileQueueDayById('1'); assert.equal(await revision(), '2');
    });
    await t.test('unsafe and missing Queue Day identities reject without numeric-coercion writes', async () => {
      await overdue();
      await assert.rejects(service.reconcileQueueDayById('9007199254740993'), { code: 'QUEUE_IDENTITY_INVALID' });
      await assert.rejects(service.reconcileQueueDayById('999'), { code: 'QUEUE_DAY_NOT_FOUND' });
      assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
    });
    await t.test('scheduled unsafe candidate skips diagnostic coercion and still processes valid candidates', async () => {
      await overdue();
      await pool.query(`INSERT INTO queue_days(id,tenant_id,location_id,business_date,state,intake_mode,initial_closes_at,current_closes_at)
        VALUES(9007199254740993,1,10,(clock_timestamp() AT TIME ZONE 'Asia/Manila')::date-1,'open','accepting',
          clock_timestamp()-interval '1 hour',clock_timestamp()-interval '2 seconds')`);
      assert.equal(await service.reconcileDueQueueDays(), 1);
      const unsafe = (await pool.query('SELECT state,reconciliation_attempt_count FROM queue_days WHERE id=9007199254740993')).rows[0];
      assert.deepEqual(unsafe, { state: 'open', reconciliation_attempt_count: 0 });
      assert.equal(await revision(), '2');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_reconciliation_failed'")).rows[0].n, 0);
    });
    await t.test('scheduled candidates and transition callbacks remain ordered', async () => {
      await overdue();
      await pool.query(`UPDATE store_locations SET timezone='Asia/Manila' WHERE id=20;
        INSERT INTO queue_days(id,tenant_id,location_id,business_date,state,intake_mode,timezone_snapshot,
          initial_closes_at,current_closes_at)
        VALUES(2,2,20,(clock_timestamp() AT TIME ZONE 'Asia/Manila')::date-1,
          'open','accepting','Asia/Manila',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '3 seconds')`);
      const callbacks = [];
      const count = await service.reconcileDueQueueDays(50, { onTransition: async transition => {
        callbacks.push(`start:${transition.locationId}`);
        await new Promise(resolve => setTimeout(resolve, 1));
        callbacks.push(`end:${transition.locationId}`);
      } });
      assert.equal(count, 2);
      assert.deepEqual(callbacks, ['start:20', 'end:20', 'start:10', 'end:10']);
      assert.equal((await day()).state, 'closed');
      assert.equal((await pool.query('SELECT state FROM queue_days WHERE id=2')).rows[0].state, 'closed');
    });
    await t.test('tenant-first grant revocation can insert its branch FK while maintenance waits', async () => {
      await overdue(); const revoker = await pool.connect(); let pending;
      try {
        await revoker.query('BEGIN'); await revoker.query('SELECT id FROM tenants WHERE id=1 FOR UPDATE');
        pending = service.reconcileQueueDayById('1'); pending.catch(() => {}); await waitForLock('FROM tenants');
        await revoker.query('UPDATE tenant_memberships SET is_active=FALSE WHERE id=1');
        await revoker.query("SET LOCAL lock_timeout='2s'"); await revoker.query('INSERT INTO tenant_membership_locations VALUES(1,10)');
        await revoker.query('COMMIT'); await pending;
      } finally { await revoker.query('ROLLBACK'); revoker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
    });
    await t.test('unsupported oldest identities cannot starve a bounded valid reconciliation batch', async () => {
      await overdue();
      await pool.query(`INSERT INTO queue_days(id,tenant_id,location_id,business_date,state,intake_mode,initial_closes_at,current_closes_at)
        SELECT 9007199254740992+n,1,10,(clock_timestamp() AT TIME ZONE 'Asia/Manila')::date-n,'open','accepting',
          clock_timestamp()-interval '100 days',clock_timestamp()-n*interval '1 day' FROM generate_series(1,55) n`);
      assert.equal(await service.reconcileDueQueueDays(1), 1);
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '2');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_days WHERE id>9007199254740991 AND state='open'")).rows[0].n, 55);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_reconciliation_failed'")).rows[0].n, 0);
    });
    await t.test('failure diagnostics do not follow a Queue Day moved after operational rollback', async () => {
      await overdue(); failure = 'INSERT INTO queue_events'; failOnce = true;
      afterRollback = async () => {
        await pool.query('UPDATE queue_days SET tenant_id=2,location_id=20 WHERE id=1');
      };
      assert.equal(await service.reconcileDueQueueDays(), 0);
      const moved = await day(); assert.equal(moved.state, 'open'); assert.equal(moved.reconciliation_attempt_count, 0);
      assert.equal(moved.last_reconciliation_error, null);
      assert.equal(await count('queue_events'), 0); assert.equal(await count('queue_notification_outbox'), 1);
      assert.equal(await revision(), '1');
      assert.equal((await pool.query('SELECT COUNT(*)::int n FROM resource_ledger_scopes WHERE tenant_id=2')).rows[0].n, 0);
    });
    await t.test('scope moved during a branch wait rolls back without touching either branch', async () => {
      await overdue(); const blocker = await pool.connect(); let pending;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM store_locations WHERE id=10 FOR UPDATE');
        pending = service.reconcileQueueDayById('1'); const denied = assert.rejects(pending, { code: 'QUEUE_SCOPE_CHANGED' });
        await waitForLock('FROM store_locations'); await blocker.query('UPDATE queue_days SET tenant_id=2,location_id=20 WHERE id=1');
        await blocker.query('COMMIT'); await denied;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'open'); assert.equal(await revision(), undefined); assert.equal(await count('queue_events'), 0);
    });
    await t.test('scoped reconciliation serializes intake behind the branch and commits one closure revision', async () => {
      await reset(); await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
      const held = hold('before'); const closing = service.reconcileQueueDayById('1'); closing.catch(() => {}); let pending;
      try {
        await Promise.race([held.entered, closing.then(() => assert.fail('pre-event barrier missing'))]);
        pending = run('pause'); const denied = assert.rejects(pending, { code: 'QUEUE_DAY_UNOPENED' });
        await waitForLock('FROM store_locations'); held.release(); await closing; await denied;
      } finally { held.release(); await closing.catch(() => {}); if (pending) await pending.catch(() => {}); }
      assert.equal((await day()).state, 'closed'); assert.equal(await count('queue_events'), 1);
      assert.equal(await revision(), '2');
    });
    async function splitHourDay({ secondActive = false } = {}) {
      await pool.query('TRUNCATE queue_stage_attempts,ticket_service_plans');
      await reset();
      const current = new Date();
      const offset = 12 - current.getUTCHours();
      const timezone = offset >= 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
      const { getZonedParts, localDateTimeToInstant } = require('../src/services/queueDayTime');
      const zoned = getZonedParts(current, timezone);
      assert.equal(zoned.hour, 12);
      const minutes = zoned.hour * 60 + zoned.minute;
      const hhmm = value => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
      const firstClose = minutes - 2;
      const secondOpen = minutes + (secondActive ? -1 : 2);
      const instant = value => localDateTimeToInstant({
        year: zoned.year, month: zoned.month, day: zoned.day,
        hour: Math.floor(value / 60), minute: value % 60
      }, timezone);
      const businessDate = `${zoned.year}-${String(zoned.month).padStart(2, '0')}-${String(zoned.day).padStart(2, '0')}`;
      await pool.query('DELETE FROM store_hours WHERE location_id=10');
      await pool.query('UPDATE store_locations SET timezone=$1 WHERE id=10', [timezone]);
      await pool.query(`UPDATE queue_days SET business_date=$2,timezone_snapshot=$1,initial_closes_at=$3,
          effective_opens_at=$4,effective_closes_at=$3,current_closes_at=$3,next_sequence=3 WHERE id=1`,
      [timezone, businessDate, instant(firstClose), instant(minutes - 60)]);
      await pool.query(`INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed)
        VALUES(10,$1,$2,$3,FALSE),(10,$1,$4,$5,FALSE)`,
      [zoned.weekday, hhmm(minutes - 60), hhmm(firstClose), hhmm(secondOpen), hhmm(minutes + 60)]);
      await history();
      await pool.query("UPDATE tickets SET ticket_number='A001',sequence=1 WHERE id=1");
      await pool.query(`INSERT INTO tickets(id,tenant_id,location_id,status,current_queue_day_id,ticket_number,sequence)
          VALUES(2,1,10,'waiting',1,'A002',2);
        INSERT INTO queue_ticket_segments(ticket_id,queue_day_id,priority_band,sequence)
          VALUES(2,1,'normal',2)`);
      await pool.query(`INSERT INTO queue_stage_attempts(id,ticket_id,tenant_id,location_id,revision,station_queue_sequence,
          station_waiting_at,station_queue_date_key,arrival_contract_version,state)
          VALUES('00000000-0000-0000-0000-000000000001',2,1,10,1,2,clock_timestamp(),$1,1,'waiting')`,
      [businessDate.replaceAll('-', '')]);
      await pool.query(`INSERT INTO ticket_service_plans(ticket_id,stage_attempt_id,workflow_mode,ticket_revision)
          VALUES(2,'00000000-0000-0000-0000-000000000001','workflow',1)`);
      return { timezone, businessDate, secondOpen, minutes, instant };
    }
    async function breakPreservedState() {
      const [tickets, segments, stages, plans, bookings, allocations] = await Promise.all([
        pool.query('SELECT id,status,current_queue_day_id,ticket_number,sequence,service_started_at FROM tickets ORDER BY id'),
        pool.query('SELECT ticket_id,queue_day_id,ended_at,segment_outcome,sequence FROM queue_ticket_segments ORDER BY ticket_id'),
        pool.query('SELECT id,state,station_queue_sequence,station_waiting_at FROM queue_stage_attempts'),
        pool.query('SELECT ticket_id,stage_attempt_id,ticket_revision FROM ticket_service_plans'),
        pool.query('SELECT id,status FROM bookings'),
        pool.query('SELECT ticket_id,released_at,expected_end_at FROM resource_allocations')
      ]);
      return [tickets, segments, stages, plans, bookings, allocations].map(result => result.rows);
    }
    function boundPaidJoinFixture({ firstIssuanceOverdue = false } = {}) {
      const queueDays = loadModuleWithMocks(require.resolve('../src/repositories/queueDays'), { '../config/db': database });
      let payment = { _id: '1', tenantId: '1', queueDayId: '1', status: 'pending',
        providerCheckoutSessionId: 'checkout-1', payload: { locationSlug: 'main' }, metadata: {} };
      const calls = { issued: 0, blocked: 0, released: 0 };
      const paymentService = loadModuleWithMocks(require.resolve('../src/services/queueJoinPaymentService'), {
        '../config/db': database,
        '../config/env': { appBaseUrl: 'http://localhost', clientUrl: 'http://localhost' },
        './platformMaintenanceService': {},
        '../repositories/billing': { recordBillingEvent: async () => ({ id: 'event-1' }) },
        '../repositories/queueJoinPayments': {
          findPaymentByProviderId: async () => payment,
          findPaymentByIdForUpdate: async () => payment,
          markPaidTicketBlocked: async () => { calls.blocked += 1; payment = { ...payment, ticketIssuanceStatus: 'refund_pending' }; return payment; },
          markPaidWithTicket: async (_id, data) => { payment = { ...payment, ticketId: data.ticketId, ticketLookupCode: data.ticketLookupCode }; return payment; }
        },
        '../repositories/tenants': { findTenantById: async () => ({ _id: '1', slug: 'test', isActive: true }) },
        '../repositories/storeLocations': { findLocationById: async () => ({ _id: '10', slug: 'main', isActive: true, queueLifecycleMode: 'enforced' }) },
        '../repositories/queueDays': queueDays,
        './queueFeeService': { assertTenantCanAcceptCustomerJoins: async () => {} },
        './queueDayLifecycleService': service,
        './pushNotificationService': { notifyCustomerQueueUpdate: async () => {} },
        './allowanceService': { releaseReservation: async () => { calls.released += 1; } },
        './storeHoursService': {},
        './queueService': {
          assertWaitingIntakeCapacityAvailable: async () => {},
          createTicketForTenantInTransaction: async client => {
            calls.issued += 1;
            if (firstIssuanceOverdue && calls.issued === 1) {
              await client.query("INSERT INTO tickets(id,tenant_id,location_id,status,current_queue_day_id) VALUES(4,1,10,'waiting',1)");
              throw Object.assign(new Error('Queue Day deadline elapsed.'), { code: 'QUEUE_DAY_OVERDUE' });
            }
            await client.query("INSERT INTO tickets(id,tenant_id,location_id,status,current_queue_day_id) VALUES(3,1,10,'waiting',1)");
            return { _id: '3', currentQueueDayId: '1', lookupCode: 'PAID3', ticketNumber: 'A003' };
          },
          recordCreatedTicketEvent: async () => {},
          maybeNotifyUpcomingTickets: async () => {},
          publishSnapshot: async () => ({})
        }
      });
      const complete = () => paymentService.handlePayMongoPaidCheckout(
        { id: 'checkout-1', attributes: { payments: [{ id: 'provider-1', attributes: { paid_at: new Date().toISOString() } }] } },
        { data: { id: 'event-1', attributes: { type: 'checkout_session.payment.paid' } } }
      );
      return { complete, calls };
    }
    await t.test('concurrent scheduled and Platform reconciliation start one break without changing active work', async () => {
      await splitHourDay(); const before = await breakPreservedState();
      await pool.query("UPDATE queue_days SET last_reconciliation_error='previous failure' WHERE id=1");
      const [scheduled, retry] = await Promise.allSettled([service.reconcileDueQueueDays(), service.reconcileQueueDayById('1')]);
      if (retry.status === 'rejected') assert.equal(retry.reason.code, 'QUEUE_STATE_CHANGED');
      else assert.equal(retry.value.break, true);
      assert.equal((scheduled.status === 'fulfilled' ? scheduled.value : 0)
        + Number(retry.status === 'fulfilled' && !retry.value.idempotent), 1);
      assert.equal((await day()).state, 'open'); assert.equal((await day()).intake_mode, 'paused');
      assert.equal((await day()).next_sequence, 3); assert.equal(await revision(), '2');
      assert.equal((await day()).last_reconciliation_error, null);
      assert.ok((await day()).last_reconciled_at);
      assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 1);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 0);
      assert.equal((await pool.query("SELECT status FROM queue_notification_outbox WHERE idempotency_key='old-warning'")).rows[0].status, 'obsolete');
      await assert.rejects(service.assertIntakeOpen(tenant, location), { code: 'QUEUE_INTAKE_PAUSED' });
      await assert.rejects(run('resume'), { code: 'QUEUE_OUTSIDE_EFFECTIVE_HOURS' });
      assert.deepEqual(await breakPreservedState(), before);
    });
    await t.test('bound paid join at first split break blocks payment and preserves the open Queue Day', async () => {
      await splitHourDay(); const before = await breakPreservedState();
      const { complete, calls } = boundPaidJoinFixture();
      const result = await complete();
      assert.equal(result.payment.ticketIssuanceStatus, 'refund_pending');
      assert.deepEqual(calls, { issued: 0, blocked: 1, released: 1 });
      assert.equal((await day()).state, 'open'); assert.equal((await day()).intake_mode, 'paused');
      assert.equal(await revision(), '2'); assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 1);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 0);
      await complete(); assert.deepEqual(calls, { issued: 0, blocked: 1, released: 1 });
    });
    await t.test('bound paid join advances adjacent hours and issues one ticket', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      await pool.query(`UPDATE store_hours SET opens_at=(SELECT MIN(closes_at) FROM store_hours WHERE location_id=10)
        WHERE id=(SELECT MAX(id) FROM store_hours WHERE location_id=10)`);
      const { complete, calls } = boundPaidJoinFixture();
      const result = await complete();
      assert.equal(result.payment.ticketId, '3');
      assert.deepEqual(calls, { issued: 1, blocked: 0, released: 0 });
      assert.equal((await day()).state, 'open'); assert.equal((await day()).intake_mode, 'accepting');
      assert.equal(await revision(), '2');
      assert.equal((await pool.query('SELECT COUNT(*)::int n FROM tickets WHERE id=3')).rows[0].n, 1);
      assert.deepEqual((await breakPreservedState()).map((rows, index) => index === 0 ? rows.filter(row => row.id !== '3') : rows), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_interval_advanced'")).rows[0].n, 1);
      await complete(); assert.deepEqual(calls, { issued: 1, blocked: 0, released: 0 });
    });
    await t.test('bound paid join retries once after a savepoint deadline race and rolls back first issuance', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()+interval '5 minutes',deadline_version=2 WHERE id=1");
      paidSavepointDeadlineRace = true;
      const { complete, calls } = boundPaidJoinFixture({ firstIssuanceOverdue: true });
      const result = await complete();
      assert.equal(result.payment.ticketId, '3');
      assert.deepEqual(calls, { issued: 2, blocked: 0, released: 0 });
      assert.equal((await pool.query('SELECT COUNT(*)::int n FROM tickets WHERE id=4')).rows[0].n, 0);
      assert.equal((await pool.query('SELECT COUNT(*)::int n FROM tickets WHERE id=3')).rows[0].n, 1);
      assert.equal((await day()).intake_mode, 'accepting'); assert.equal(await revision(), '2');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_interval_advanced'")).rows[0].n, 1);
      assert.deepEqual((await breakPreservedState()).map((rows, index) => index === 0 ? rows.filter(row => row.id !== '3') : rows), before);
      await complete(); assert.deepEqual(calls, { issued: 2, blocked: 0, released: 0 });
    });
    await t.test('bound paid deadline race enters a true break and blocks without terminal closure', async () => {
      await splitHourDay(); const before = await breakPreservedState();
      await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()+interval '5 minutes',deadline_version=2 WHERE id=1");
      paidSavepointDeadlineRace = true;
      const { complete, calls } = boundPaidJoinFixture({ firstIssuanceOverdue: true });
      const result = await complete();
      assert.equal(result.payment.ticketIssuanceStatus, 'refund_pending');
      assert.deepEqual(calls, { issued: 1, blocked: 1, released: 1 });
      assert.equal((await pool.query('SELECT COUNT(*)::int n FROM tickets WHERE id=4')).rows[0].n, 0);
      assert.equal((await day()).state, 'open'); assert.equal((await day()).intake_mode, 'paused');
      assert.equal(await revision(), '2'); assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 1);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 0);
    });
    await t.test('operator resumes the same Queue Day in the next window, then final close occurs once', async () => {
      const setup = await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      const breakResult = await service.reconcileQueueDayById('1'); assert.equal(breakResult.break, true);
      const resumed = await run('open', { expectedVersion: 2 }); assert.equal(resumed.idempotent, false);
      assert.equal(resumed.queueDay.businessDate, setup.businessDate);
      assert.equal((await day()).id, '1'); assert.equal((await day()).intake_mode, 'accepting');
      assert.equal(await revision(), '3'); assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_ended'")).rows[0].n, 1);
      await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '1 second' WHERE id=1");
      const first = await service.reconcileDueQueueDays(); const second = await service.reconcileDueQueueDays();
      assert.equal(first, 1); assert.equal(second, 0);
      assert.equal((await day()).state, 'closed'); assert.equal(await revision(), '4');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 1);
      assert.equal((await pool.query('SELECT released_at FROM resource_allocations')).rows[0].released_at, null);
    });
    await t.test('resume intake is allowed only after the stored next opening and preserves the day', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      await service.reconcileQueueDayById('1');
      const resumed = await run('resume'); assert.equal(resumed.queueDay.intakeMode, 'accepting');
      assert.equal((await day()).state, 'open'); assert.equal((await day()).version, 3);
      assert.equal(await revision(), '3'); assert.deepEqual(await breakPreservedState(), before);
    });
    await t.test('open reconciles a due first window then resumes with the original expected version', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      await assert.rejects(run('open', { expectedVersion: 99 }), { code: 'QUEUE_STATE_CHANGED' });
      assert.equal((await day()).version, 1); assert.equal(await revision(), undefined);
      const resumed = await run('open', { expectedVersion: 1 });
      assert.equal(resumed.queueDay.version, 3);
      assert.equal(resumed.queueDay.intakeMode, 'accepting');
      assert.equal(await revision(), '2'); assert.deepEqual(await breakPreservedState(), before);
      assert.deepEqual((await pool.query('SELECT event_type FROM queue_events ORDER BY id')).rows,
        [{ event_type: 'queue_day_break_started' }, { event_type: 'queue_day_break_ended' }]);
    });
    await t.test('operator resume rechecks edited live hours during a break', async () => {
      await splitHourDay({ secondActive: true }); await service.reconcileQueueDayById('1');
      const paused = await day(); const work = await breakPreservedState();
      await pool.query('UPDATE store_hours SET is_closed=TRUE WHERE location_id=10 AND opens_at=(SELECT MAX(opens_at) FROM store_hours WHERE location_id=10)');
      await assert.rejects(run('resume'), { code: 'QUEUE_OUTSIDE_EFFECTIVE_HOURS' });
      assert.deepEqual(await day(), paused); assert.deepEqual(await breakPreservedState(), work);
      assert.equal(await revision(), '2');
    });
    await t.test('ordinary pause resumes after live hours lengthen or shorten within its snapshot', async () => {
      const setup = await splitHourDay({ secondActive: true });
      await service.reconcileQueueDayById('1'); await run('open');
      const work = await breakPreservedState();
      const second = (await pool.query('SELECT id FROM store_hours WHERE location_id=10 ORDER BY opens_at DESC LIMIT 1')).rows[0];
      const hhmm = value => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
      await run('pause');
      const paused = await day();
      await pool.query('UPDATE store_hours SET closes_at=$1 WHERE id=$2', [hhmm(setup.minutes + 90), second.id]);
      await run('resume', { expectedVersion: paused.version });
      assert.equal(new Date((await day()).current_closes_at).toISOString(), new Date(paused.current_closes_at).toISOString());
      await run('pause');
      await pool.query('UPDATE store_hours SET closes_at=$1 WHERE id=$2', [hhmm(setup.minutes + 30), second.id]);
      await run('open');
      assert.equal(new Date((await day()).current_closes_at).toISOString(), setup.instant(setup.minutes + 30).toISOString());
      assert.deepEqual(await breakPreservedState(), work);
      await run('close');
      assert.equal((await run('reopen')).queueDay.intakeMode, 'accepting');
    });
    await t.test('open cannot bypass a stored future break opening after live hours are edited', async () => {
      const setup = await splitHourDay();
      await service.reconcileQueueDayById('1');
      const paused = await day(); const work = await breakPreservedState();
      const first = (await pool.query('SELECT id FROM store_hours WHERE location_id=10 ORDER BY opens_at LIMIT 1')).rows[0];
      const newClose = setup.minutes + 1;
      await pool.query('UPDATE store_hours SET closes_at=$1 WHERE id=$2',
        [`${String(Math.floor(newClose / 60)).padStart(2, '0')}:${String(newClose % 60).padStart(2, '0')}`, first.id]);
      await assert.rejects(run('open'), { code: 'QUEUE_OUTSIDE_EFFECTIVE_HOURS' });
      assert.deepEqual(await day(), paused); assert.deepEqual(await breakPreservedState(), work);
    });
    await t.test('opening a manually paused day preserves its authorized extended deadline', async () => {
      const setup = await splitHourDay({ secondActive: true });
      await service.reconcileQueueDayById('1'); await run('open');
      const extendedClose = setup.instant(setup.minutes + 90);
      await pool.query('UPDATE queue_days SET current_closes_at=$1,deadline_version=deadline_version+1 WHERE id=1', [extendedClose]);
      await run('pause');
      const paused = await day();
      await run('open', { expectedVersion: paused.version });
      const resumed = await day();
      assert.equal(resumed.intake_mode, 'accepting');
      assert.equal(new Date(resumed.current_closes_at).toISOString(), extendedClose.toISOString());
      assert.equal(new Date(resumed.effective_closes_at).toISOString(), setup.instant(setup.minutes + 60).toISOString());
      assert.equal(resumed.deadline_version, paused.deadline_version + 1);
    });
    await t.test('removed second window causes final close, never a phantom break', async () => {
      await splitHourDay();
      await pool.query('UPDATE store_hours SET is_closed=TRUE WHERE location_id=10 AND opens_at=(SELECT MAX(opens_at) FROM store_hours WHERE location_id=10)');
      const result = await service.reconcileQueueDayById('1');
      assert.equal(result.break, undefined); assert.equal((await day()).state, 'closed');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 0);
    });
    await t.test('an overnight second window keeps the opening business date after local midnight', async () => {
      await splitHourDay();
      const observed = new Date();
      const utcHour = observed.getUTCHours();
      const offset = utcHour <= 12 ? -utcHour : 24 - utcHour;
      const timezone = offset >= 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
      const { getZonedParts, localDateTimeToInstant } = require('../src/services/queueDayTime');
      const today = getZonedParts(observed, timezone); assert.equal(today.hour, 0);
      const yesterdayUtc = new Date(Date.UTC(today.year, today.month - 1, today.day) - 86400000);
      const previous = { year: yesterdayUtc.getUTCFullYear(), month: yesterdayUtc.getUTCMonth() + 1,
        day: yesterdayUtc.getUTCDate(), weekday: yesterdayUtc.getUTCDay() };
      const businessDate = `${previous.year}-${String(previous.month).padStart(2, '0')}-${String(previous.day).padStart(2, '0')}`;
      const firstClose = localDateTimeToInstant({ ...previous, hour: 23 }, timezone);
      const firstOpen = localDateTimeToInstant({ ...previous, hour: 22 }, timezone);
      await pool.query('DELETE FROM store_hours WHERE location_id=10');
      await pool.query('UPDATE store_locations SET timezone=$1 WHERE id=10', [timezone]);
      await pool.query(`UPDATE queue_days SET business_date=$1,timezone_snapshot=$2,
        effective_opens_at=$3,effective_closes_at=$4,current_closes_at=$4,initial_closes_at=$4 WHERE id=1`,
      [businessDate, timezone, firstOpen, firstClose]);
      await pool.query(`INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed)
        VALUES(10,$1,'22:00','23:00',FALSE),(10,$1,'23:30','01:30',FALSE)`, [previous.weekday]);
      await pool.query('UPDATE queue_stage_attempts SET station_queue_date_key=$1', [businessDate.replaceAll('-', '')]);
      const before = await breakPreservedState();
      const result = await service.reconcileQueueDayById('1'); assert.equal(result.break, true);
      assert.equal(result.queueDay.businessDate, businessDate);
      assert.equal(result.queueDay.effectiveClosesAt.toISOString(),
        localDateTimeToInstant({ year: today.year, month: today.month, day: today.day, hour: 1, minute: 30 }, timezone).toISOString());
      assert.equal((await run('open')).queueDay.businessDate, businessDate);
      assert.equal((await day()).intake_mode, 'accepting'); assert.deepEqual(await breakPreservedState(), before);
    });
    await t.test('adjacent intervals advance once without pausing admission', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      await pool.query("UPDATE queue_days SET last_reconciliation_error='previous failure' WHERE id=1");
      await pool.query(`UPDATE store_hours SET opens_at=(SELECT MIN(closes_at) FROM store_hours WHERE location_id=10)
        WHERE id=(SELECT MAX(id) FROM store_hours WHERE location_id=10)`);
      const result = await service.reconcileQueueDayById('1');
      assert.equal(result.continuous, true); assert.equal((await day()).intake_mode, 'accepting');
      assert.equal((await day()).last_reconciliation_error, null);
      assert.ok((await day()).last_reconciled_at);
      assert.equal(await revision(), '2'); assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_interval_advanced'")).rows[0].n, 1);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 0);
      assert.equal((await pool.query("SELECT status FROM queue_notification_outbox WHERE idempotency_key='old-warning'")).rows[0].status, 'obsolete');
      assert.equal((await service.assertIntakeOpen(tenant, location))._id, '1');
    });
    await t.test('extension overlapping the next interval advances without a false break', async () => {
      await splitHourDay({ secondActive: true });
      await pool.query("UPDATE queue_days SET current_closes_at=clock_timestamp()-interval '20 seconds' WHERE id=1");
      const result = await service.reconcileQueueDayById('1');
      assert.equal(result.continuous, true); assert.equal((await day()).intake_mode, 'accepting');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 0);
    });
    await t.test('late reconciliation follows an extension bridging multiple windows', async () => {
      const setup = await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      const windows = (await pool.query('SELECT id,weekday FROM store_hours WHERE location_id=10 ORDER BY opens_at')).rows;
      await pool.query('UPDATE store_hours SET closes_at=$1 WHERE id=$2', [
        `${String(Math.floor((setup.minutes - 6) / 60)).padStart(2, '0')}:${String((setup.minutes - 6) % 60).padStart(2, '0')}`,
        windows[0].id
      ]);
      const hhmm = value => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
      await pool.query('UPDATE store_hours SET opens_at=$1,closes_at=$2 WHERE id=$3',
        [hhmm(setup.minutes - 4), hhmm(setup.minutes - 2), windows[1].id]);
      await pool.query('INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed) VALUES(10,$1,$2,$3,FALSE)',
        [windows[1].weekday, hhmm(setup.minutes - 2), hhmm(setup.minutes + 60)]);
      await pool.query('UPDATE queue_days SET initial_closes_at=$1,effective_closes_at=$1,current_closes_at=$2,deadline_version=2 WHERE id=1',
        [setup.instant(setup.minutes - 6), setup.instant(setup.minutes - 3)]);
      const result = await service.reconcileQueueDayById('1');
      assert.equal(result.continuous, true);
      assert.equal((await day()).intake_mode, 'accepting');
      assert.equal(await revision(), '2');
      assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 0);
    });
    await t.test('late reconciliation advances across multiple adjacent windows without a break', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      const windows = (await pool.query('SELECT id,weekday,opens_at,closes_at FROM store_hours WHERE location_id=10 ORDER BY opens_at')).rows;
      const secondOpens = windows[1].opens_at;
      const secondCloses = windows[1].closes_at;
      await pool.query('UPDATE store_hours SET opens_at=$1,closes_at=$2 WHERE id=$3',
        [windows[0].closes_at, secondOpens, windows[1].id]);
      await pool.query('INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed) VALUES(10,$1,$2,$3,FALSE)',
        [windows[1].weekday, secondOpens, secondCloses]);
      const result = await service.reconcileQueueDayById('1');
      assert.equal(result.continuous, true); assert.equal((await day()).state, 'open');
      assert.equal((await day()).intake_mode, 'accepting'); assert.equal((await day()).version, 2);
      assert.equal(await revision(), '2'); assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_interval_advanced'")).rows[0].n, 1);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 0);
    });
    await t.test('manual pause and close can resume or reopen during an authorized extension', async () => {
      await splitHourDay();
      await pool.query(`UPDATE queue_days SET current_closes_at=clock_timestamp()+interval '10 minutes',
        deadline_version=2,intake_mode='paused' WHERE id=1`);
      assert.equal((await run('resume')).queueDay.intakeMode, 'accepting');
      assert.equal((await day()).state, 'open');
      await run('close');
      assert.equal((await run('reopen')).queueDay.intakeMode, 'accepting');
      assert.equal((await day()).state, 'open');
    });
    await t.test('manual close during a split gap cannot reopen before the next window', async () => {
      await splitHourDay();
      assert.equal((await service.reconcileQueueDayById('1')).break, true);
      await run('close'); const closed = await day();
      await assert.rejects(run('reopen'), { code: 'QUEUE_OUTSIDE_EFFECTIVE_HOURS' });
      assert.deepEqual(await day(), closed);
      await assert.rejects(service.assertIntakeOpen(tenant, location), { code: 'QUEUE_DAY_UNOPENED' });
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_reopened'")).rows[0].n, 0);
    });
    await t.test('operator pause at an adjacent boundary advances and pauses in one scope revision', async () => {
      await splitHourDay({ secondActive: true });
      await pool.query(`UPDATE store_hours SET opens_at=(SELECT MIN(closes_at) FROM store_hours WHERE location_id=10)
        WHERE id=(SELECT MAX(id) FROM store_hours WHERE location_id=10)`);
      const paused = await run('pause', { expectedVersion: 1 });
      assert.equal(paused.queueDay.intakeMode, 'paused'); assert.equal((await day()).state, 'open');
      assert.equal(await revision(), '2');
      assert.deepEqual((await pool.query('SELECT event_type FROM queue_events ORDER BY id')).rows,
        [{ event_type: 'queue_day_interval_advanced' }, { event_type: 'queue_day_paused' }]);
    });
    await t.test('caller-owned admission advances an adjacent interval inside its transaction', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      await pool.query(`UPDATE store_hours SET opens_at=(SELECT MIN(closes_at) FROM store_hours WHERE location_id=10)
        WHERE id=(SELECT MAX(id) FROM store_hours WHERE location_id=10)`);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        assert.equal((await service.assertIntakeOpen(tenant, location, { client }))._id, '1');
        await client.query('COMMIT');
      } finally { client.release(); }
      assert.equal((await day()).version, 2); assert.deepEqual(await breakPreservedState(), before);
      const admitted = await pool.connect();
      try {
        await admitted.query('BEGIN');
        assert.equal((await service.assertIntakeOpen(tenant, location, { client: admitted }))._id, '1');
        await admitted.query('ROLLBACK');
      } finally { admitted.release(); }
      assert.equal((await day()).state, 'open'); assert.equal(await revision(), undefined);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_interval_advanced'")).rows[0].n, 1);
    });
    await t.test('queue-service transaction path pauses a true break without final close', async () => {
      await splitHourDay(); const before = await breakPreservedState();
      const queue = loadModuleWithMocks(require.resolve('../src/services/queueService'), {
        '../config/db': database, './queueDayLifecycleService': service,
        './queueSnapshotHelpers': { resolveLocation: async () => location }
      });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await assert.rejects(queue.assertQueueDayOpen(tenant, location, { client }), { code: 'QUEUE_DAY_OVERDUE' });
        await client.query('COMMIT');
      } finally { client.release(); }
      assert.equal((await day()).state, 'open'); assert.equal((await day()).intake_mode, 'paused');
      assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 1);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 0);
    });
    await t.test('queue-service transaction path advances an adjacent window and rolls back atomically', async () => {
      await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
      await pool.query(`UPDATE store_hours SET opens_at=(SELECT MIN(closes_at) FROM store_hours WHERE location_id=10)
        WHERE id=(SELECT MAX(id) FROM store_hours WHERE location_id=10)`);
      const queue = loadModuleWithMocks(require.resolve('../src/services/queueService'), {
        '../config/db': database, './queueDayLifecycleService': service,
        './queueSnapshotHelpers': { resolveLocation: async () => location }
      });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        assert.equal((await queue.assertQueueDayOpen(tenant, location, { client }))._id, '1');
        await client.query('ROLLBACK');
      } finally { client.release(); }
      assert.equal((await day()).version, 1); assert.equal(await revision(), undefined);
      assert.deepEqual(await breakPreservedState(), before); assert.equal(await count('queue_events'), 0);
      assert.equal((await queue.assertQueueDayOpen(tenant, location))._id, '1');
      assert.equal((await day()).version, 2); assert.equal(await revision(), '2');
    });
    for (const channel of ['online', 'qr', 'vendor']) {
      await t.test(`${channel} join wrapper commits first-window break without closing active work`, async () => {
        await splitHourDay(); const before = await breakPreservedState();
        await pool.query('INSERT INTO resource_ledger_scopes(tenant_id,location_id) VALUES(1,10)');
        const transact = async callback => database.withTransaction(client => callback(client, {}));
        const queue = loadModuleWithMocks(require.resolve('../src/services/queueService'), {
          '../config/db': database, './queueDayLifecycleService': service,
          './queueSnapshotHelpers': { resolveLocation: async () => ({ ...location, timezone: 'Asia/Manila' }) },
          './platformMaintenanceService': { assertNewIntake: async () => {} },
          './vendorQueueTransactionService': { withVendorQueueTransaction: async (_options, callback) => transact(callback) },
          './customerQueueIssuanceService': { withCustomerQueueIssuance: async (_options, callback) =>
            transact(client => callback(client, { tenant, location: { ...location, timezone: 'Asia/Manila' } })) }
        });
        await assert.rejects(queue.createTicket({ tenant, location, joinChannel: channel,
          actorUserId: channel === 'vendor' ? '1' : undefined }), { code: 'QUEUE_DAY_OVERDUE' });
        assert.equal((await day()).state, 'open'); assert.equal((await day()).intake_mode, 'paused');
        assert.deepEqual(await breakPreservedState(), before); assert.equal(await revision(), '2');
        assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 1);
        assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 0);
      });
    }
    for (const channel of ['customer', 'vendor']) {
      await t.test(`${channel} callback-overdue savepoint retries once after adjacent advance`, async () => {
        await splitHourDay({ secondActive: true }); const before = await breakPreservedState();
        await pool.query(`UPDATE store_hours SET opens_at=(SELECT MIN(closes_at) FROM store_hours WHERE location_id=10)
          WHERE id=(SELECT MAX(id) FROM store_hours WHERE location_id=10)`);
        await pool.query('INSERT INTO resource_ledger_scopes(tenant_id,location_id) VALUES(1,10)');
        const transact = callback => database.withTransaction(client => callback(client, {}));
        let firstRead = true;
        const lifecycleAtCallbackBoundary = { ...service, getAuthoritativeQueueDay: async (...args) => {
          const current = await service.getAuthoritativeQueueDay(...args);
          if (!firstRead) return current;
          firstRead = false;
          return { ...current, currentClosesAt: new Date(Date.now() + 60_000) };
        } };
        const queue = loadModuleWithMocks(require.resolve('../src/services/queueService'), {
          '../config/db': database, './queueDayLifecycleService': lifecycleAtCallbackBoundary,
          './vendorQueueTransactionService': { withVendorQueueTransaction: async (_options, callback) => transact(callback) },
          './customerQueueIssuanceService': { withCustomerQueueIssuance: async (_options, callback) =>
            transact(client => callback(client, { tenant, location: { ...location, timezone: 'Asia/Manila' } })) }
        });
        let calls = 0;
        const callback = async (_client, scope) => {
          calls += 1;
          if (calls === 1) {
            throw Object.assign(new Error('deadline passed during action'), { code: 'QUEUE_DAY_OVERDUE' });
          }
          assert.equal(scope.queueDay.version, 2);
          return { changed: false, admitted: true };
        };
        const result = channel === 'vendor'
          ? await queue.internalQueueDayTransactions.withOpenVendorQueueTransaction(tenant, location,
            { actorUserId: '1' }, 'tenant.queue.operate', callback)
          : await queue.internalQueueDayTransactions.withOpenCustomerQueueIssuance(tenant, location, '2', callback);
        assert.equal(result.admitted, true); assert.equal(calls, 2);
        assert.equal((await day()).state, 'open'); assert.equal((await day()).version, 2);
        assert.equal(await revision(), '2'); assert.deepEqual(await breakPreservedState(), before);
        assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_interval_advanced'")).rows[0].n, 1);
      });
    }
    await t.test('customer callback-overdue savepoint commits a true break and rejects without retry', async () => {
      await splitHourDay(); const before = await breakPreservedState();
      await pool.query('INSERT INTO resource_ledger_scopes(tenant_id,location_id) VALUES(1,10)');
      let firstRead = true;
      const lifecycleAtCallbackBoundary = { ...service, getAuthoritativeQueueDay: async (...args) => {
        const current = await service.getAuthoritativeQueueDay(...args);
        if (!firstRead) return current;
        firstRead = false;
        return { ...current, currentClosesAt: new Date(Date.now() + 60_000) };
      } };
      const queue = loadModuleWithMocks(require.resolve('../src/services/queueService'), {
        '../config/db': database, './queueDayLifecycleService': lifecycleAtCallbackBoundary,
        './customerQueueIssuanceService': { withCustomerQueueIssuance: async (_options, callback) =>
          database.withTransaction(client => callback(client, { tenant, location: { ...location, timezone: 'Asia/Manila' } })) }
      });
      let calls = 0;
      await assert.rejects(queue.internalQueueDayTransactions.withOpenCustomerQueueIssuance(tenant, location, '2', async () => {
        calls += 1;
        throw Object.assign(new Error('deadline passed during action'), { code: 'QUEUE_DAY_OVERDUE' });
      }), { code: 'QUEUE_DAY_OVERDUE' });
      assert.equal(calls, 1); assert.equal((await day()).state, 'open');
      assert.equal((await day()).intake_mode, 'paused'); assert.equal(await revision(), '2');
      assert.deepEqual(await breakPreservedState(), before);
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 1);
    });
    for (const caller of ['snapshot', 'admission', 'vendor-intake', 'stale-open']) {
      await t.test(`${caller} reconciles the first window into a break instead of final closure`, async () => {
        await splitHourDay({ secondActive: caller === 'stale-open' });
        const before = await breakPreservedState();
        if (caller === 'snapshot') assert.equal((await service.closeQueueDay(tenant, location)).break, true);
        if (caller === 'admission') await assert.rejects(service.assertIntakeOpen(tenant, location), { code: 'QUEUE_INTAKE_PAUSED' });
        if (caller === 'vendor-intake') await assert.rejects(run('resume'), { code: 'QUEUE_INTAKE_PAUSED' });
        if (caller === 'stale-open') assert.equal((await run('open')).queueDay.intakeMode, 'accepting');
        assert.equal((await day()).state, 'open'); assert.equal(await revision(), '2');
        assert.deepEqual(await breakPreservedState(), before);
        assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 1);
        assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_closed'")).rows[0].n, 0);
      });
    }
    await t.test('explicit operator close remains final and break-event failure rolls back everything', async () => {
      await splitHourDay();
      await run('close'); assert.equal((await day()).state, 'closed');
      assert.equal((await pool.query("SELECT COUNT(*)::int n FROM queue_events WHERE event_type='queue_day_break_started'")).rows[0].n, 0);
      await splitHourDay(); const before = await day(); const work = await breakPreservedState();
      failure = 'INSERT INTO queue_events';
      await assert.rejects(service.reconcileQueueDayById('1'), /injected write failure/);
      failure = null;
      assert.deepEqual(await day(), before); assert.deepEqual(await breakPreservedState(), work);
      assert.equal(await revision(), undefined);
      assert.equal((await pool.query('SELECT COUNT(*)::int n FROM queue_events')).rows[0].n, 0);
    });
  } finally {
    eventBarrier = null; beforeEvent = null;
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await pool.end();
  }
});

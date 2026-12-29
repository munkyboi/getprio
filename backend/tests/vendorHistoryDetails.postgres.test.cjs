const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const url = process.env.VENDOR_HISTORY_TEST_DATABASE_URL;

test("Vendor History reads real scoped timing and staff without enriching queue snapshots", { skip: !url }, async () => {
  const target = new URL(url);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/getprio_vendor_history_test");
  const client = new Client(url);
  const dbPath = require.resolve("../src/config/db");
  const original = require.cache[dbPath];
  await client.connect();
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: client } };
  const repository = require("../src/repositories/tickets");
  try {
    await client.query(`
      CREATE TEMP TABLE tickets (
        id bigint, tenant_id bigint, location_id bigint, user_id bigint, service_counter_id bigint,
        ticket_number text, sequence integer, date_key text DEFAULT '20261228', queue_date_key text,
        lookup_code text, developer_project_id bigint, developer_environment text, external_reference text,
        customer_name text, customer_email text, customer_phone text, notify_by_email boolean, notify_by_sms boolean,
        join_channel text, status text, notes text, notified_almost_there_at timestamptz, notified_called_at timestamptz,
        called_at timestamptz, customer_confirmed_at timestamptz, served_at timestamptz,
        service_started_at timestamptz, service_ended_at timestamptz, service_outcome text,
        service_started_by_user_id bigint, service_ended_by_user_id bigint,
        skipped_at timestamptz, cancelled_at timestamptz, unserved_at timestamptz,
        carried_over_at timestamptz, carry_over_count integer, service_priority_band text DEFAULT 'normal',
        rejoin_deadline_at timestamptz, original_queue_day_id bigint, current_queue_day_id bigint, status_reason text,
        pending_carry_over_since timestamptz, carry_over_expires_at timestamptz, carry_over_consumed boolean,
        terminal_at timestamptz, replacement_for_ticket_id bigint, email_journey_mode text,
        created_at timestamptz DEFAULT '2026-12-28T03:00:00Z', updated_at timestamptz DEFAULT NOW()
      );
      CREATE TEMP TABLE users (id bigint, display_name text, name text, deletion_requested_at timestamptz);
      CREATE TEMP TABLE bookings (tenant_id bigint, location_id bigint, queue_ticket_id bigint, checked_in_at timestamptz);
      CREATE TEMP TABLE ticket_service_plans (tenant_id bigint, location_id bigint, ticket_id bigint, source text, workflow_mode text);
      CREATE TEMP TABLE queue_stage_attempts (tenant_id bigint, location_id bigint, ticket_id bigint, assigned_user_id bigint, started_at timestamptz, ended_at timestamptz);
      CREATE TEMP TABLE queue_events (id bigint, tenant_id bigint, location_id bigint, ticket_id bigint, actor_user_id bigint,
        event_type text, to_status text, source text, actor_role text, created_at timestamptz);
      INSERT INTO users VALUES (1, '  First Staff  ', 'Timely Staff', NULL), (2, '', 'Final Staff', NULL),
        (3, 'Deleted staff', 'Deleted account', NOW()), (4, 'Wrong scope', 'Wrong account', NULL);
      INSERT INTO tickets (id, tenant_id, location_id, ticket_number, status, served_at, service_started_at,
        service_ended_at, service_outcome, service_started_by_user_id, service_ended_by_user_id) VALUES
        (10, 1, 7, 'W010', 'served', '2026-12-28T04:48:00Z', '2026-12-28T04:24:00Z', '2026-12-28T04:48:00Z', 'completed', 1, 2),
        (11, 1, 7, 'W011', 'served', '2026-12-28T04:48:00Z', NULL, NULL, NULL, NULL, NULL),
        (12, 1, 7, 'W012', 'served', '2026-12-28T04:48:00Z', '2026-12-28T04:24:00Z', '2026-12-28T04:48:00Z', 'completed', 3, 3),
        (13, 1, 7, 'W013', 'cancelled', NULL, NULL, NULL, NULL, NULL, NULL),
        (14, 1, 7, 'W014', 'served', '2026-12-28T04:48:00Z', NULL, NULL, NULL, NULL, NULL),
        (99, 1, 8, 'OtherBranch', 'served', NULL, NULL, NULL, NULL, 4, 4),
        (100, 2, 7, 'OtherTenant', 'served', NULL, NULL, NULL, NULL, 4, 4);
      INSERT INTO bookings VALUES (1, 7, 10, '2026-12-28T03:40:00Z'), (2, 7, 12, '2026-12-28T04:10:00Z');
      INSERT INTO ticket_service_plans VALUES (1, 7, 12, 'booking', 'linear'), (1, 7, 14, 'queue', 'multi_station');
      INSERT INTO queue_stage_attempts VALUES
        (1, 7, 14, 2, NOW(), NOW()), (1, 7, 14, 2, NOW(), NOW()), (1, 7, 14, 3, NOW(), NOW()),
        (1, 7, 14, 4, NOW(), NULL), (1, 8, 14, 4, NOW(), NOW()), (2, 7, 14, 4, NOW(), NOW());
      INSERT INTO queue_events VALUES
        (1, 1, 7, 11, 2, 'ticket_served', 'served', 'vendor', 'vendor', NOW()),
        (2, 1, 8, 11, 4, 'ticket_served', 'served', 'vendor', 'vendor', NOW()),
        (3, 2, 7, 11, 4, 'ticket_served', 'served', 'vendor', 'vendor', NOW());
      UPDATE tickets SET service_started_at = '2026-12-28T03:14:00Z', service_ended_at = '2026-12-28T04:48:00Z'
        WHERE id=14;
    `);
    const rows = await repository.listVendorHistoryTickets(1, { locationId: 7, historyDays: 7, dateKey: "20261228" });
    assert.equal(rows.length, 5);
    const byId = Object.fromEntries(rows.map(row => [row._id, row]));
    assert.equal(byId[10].joinedAt, "2026-12-28T03:40:00.000Z");
    assert.equal(byId[10].queueWaitSeconds, 2640);
    assert.equal(byId[10].serviceDurationSeconds, 1440);
    assert.equal(byId[10].startedByName, "First Staff");
    assert.equal(byId[10].completedByName, "Final Staff");
    assert.equal(byId[11].queueWaitSeconds, null);
    assert.equal(byId[11].serviceDurationSeconds, null);
    assert.equal(byId[11].completedByName, "Final Staff");
    assert.equal(byId[12].joinedAt, null);
    assert.equal(byId[12].startedByName, null);
    assert.equal(byId[12].completedByName, null);
    assert.equal(byId[13].servedAt, null);
    assert.equal(byId[14].queueWaitSeconds, 840);
    assert.equal(byId[14].serviceDurationSeconds, null);
    assert.deepEqual(byId[14].assignedStaffNames, ["Final Staff"]);
    assert.equal(Object.hasOwn(byId[10], "serviceStartedByUserId"), false);

    const ordinary = await repository.listHistoryTickets(1, { locationId: 7, dateKey: "20261228" });
    assert.equal(ordinary.length, 5);
    assert.equal(ordinary.some(row => Object.hasOwn(row, "joinedAt") || Object.hasOwn(row, "startedByName")), false);
  } finally {
    delete require.cache[require.resolve("../src/repositories/tickets")];
    if (original) require.cache[dbPath] = original;
    else delete require.cache[dbPath];
    await client.end();
  }
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { getVendorReportsSummary } = require('../src/services/vendorReportsSummaryService');

test('actual aggregate SQL respects local boundaries, status semantics and >500 rows', {
  skip: !process.env.TEST_DATABASE_URL && 'Requires owned disposable PostgreSQL TEST_DATABASE_URL'
}, async () => {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE TEMP TABLE tickets (
      tenant_id bigint, location_id bigint, queue_date_key text, served_at timestamptz,
      service_outcome text, service_ended_at timestamptz
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE bookings (
      tenant_id bigint, location_id bigint, created_at timestamptz,
      scheduled_start_at timestamptz, status text
    ) ON COMMIT DROP`);
    await client.query(`CREATE INDEX ON tickets (tenant_id, location_id, queue_date_key)`);
    await client.query(`CREATE INDEX ON bookings (tenant_id, location_id, scheduled_start_at)`);
    await client.query(`INSERT INTO tickets
      SELECT 12, 34, '20261130', '2026-11-30T10:00:00Z'::timestamptz,
        CASE WHEN n = 1 THEN 'completed' END,
        CASE WHEN n = 1 THEN '2026-11-30T10:30:00Z'::timestamptz END
      FROM generate_series(1, 601) n`);
    await client.query(`INSERT INTO tickets VALUES
      (12,34,'20261130',NULL,NULL,NULL),
      (12,35,'20261130','2026-11-30T10:00:00Z',NULL,NULL),
      (13,34,'20261130','2026-11-30T10:00:00Z',NULL,NULL),
      (12,34,'20261201','2026-12-01T10:00:00Z',NULL,NULL)`);
    await client.query(`INSERT INTO bookings VALUES
      (12,34,'2026-11-29T15:59:00Z','2026-11-29T16:01:00Z','confirmed'),
      (12,34,'2026-11-29T16:01:00Z','2026-11-29T16:01:00Z','completed'),
      (12,34,'2026-11-30T15:59:00Z','2026-11-30T15:59:00Z','reviewed'),
      (12,34,'2026-11-30T16:01:00Z','2026-11-30T16:01:00Z','rescheduled'),
      (12,34,'2026-11-29T16:01:00Z','2026-11-29T16:01:00Z','canceled'),
      (12,35,'2026-11-29T16:01:00Z','2026-11-29T16:01:00Z','completed'),
      (13,34,'2026-11-29T16:01:00Z','2026-11-29T16:01:00Z','completed')`);
    const summary = await getVendorReportsSummary({ tenant: { _id: 12, slug: 'barber' },
      location: { _id: 34, slug: 'ayala', timezone: 'Asia/Manila' },
      from: '2026-11-30', to: '2026-12-01', client });
    assert.equal(summary.daily.length, 1);
    assert.deepEqual(summary.totals, {
      queueTicketsServed: 601,
      queueServicesCompleted: 1,
      bookingRequestsCreated: 3,
      bookingsActiveConfirmedForScheduledDate: 1,
      bookingsCompletedForScheduledDate: 2
    });
    assert.equal(summary.scope.timezone, 'Asia/Manila');
    assert.equal(summary.daily[0].date, '2026-11-30');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
});

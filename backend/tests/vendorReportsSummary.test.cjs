const test = require('node:test');
const assert = require('node:assert/strict');
const { getVendorReportsSummary, parseRange } = require('../src/services/vendorReportsSummaryService');

const tenant = { _id: 12, slug: 'barber' };
const location = { _id: 34, slug: 'ayala', timezone: 'Asia/Manila' };

test('report range accepts location-local calendar dates and rejects invalid or unbounded spans', () => {
  assert.equal(parseRange('2026-11-29', '2026-12-01').days, 2);
  assert.equal(parseRange('2026-01-01', '2026-04-01').days, 90);
  for (const [from, to] of [
    ['2026-02-30', '2026-03-01'], ['2026-13-01', '2026-13-02'],
    ['2026-11-29T00:00:00Z', '2026-11-30'], ['2026-11-29', '2026-11-29'],
    ['2026-11-30', '2026-11-29'], ['2026-01-01', '2026-04-02']
  ]) assert.throws(() => parseRange(from, to), { code: 'INVALID_REPORT_RANGE', statusCode: 400 });
});

test('summary uses bounded tenant/location SQL and pads empty local days', async () => {
  let query;
  const client = { async query(sql, values) {
    query = { sql, values };
    return { rows: [{
      date: '2026-11-30', queue_tickets_served: 2, queue_services_completed: 1,
      booking_requests_created: 3, bookings_active_confirmed: 4, bookings_completed: 5,
      observed_at: new Date('2026-11-30T08:00:00Z')
    }] };
  } };
  const summary = await getVendorReportsSummary({ tenant, location, from: '2026-11-29', to: '2026-12-01', client });
  assert.deepEqual(query.values, [12, 34, '2026-11-29', '2026-12-01', 'Asia/Manila']);
  assert.match(query.sql, /queue_date_key >= to_char\(\$3::date/);
  assert.match(query.sql, /created_at >= \(\$3::date::timestamp without time zone AT TIME ZONE \$5\)/);
  assert.match(query.sql, /created_at < \(\$4::date::timestamp without time zone AT TIME ZONE \$5\)/);
  assert.match(query.sql, /scheduled_start_at >= \(\$3::date::timestamp without time zone AT TIME ZONE \$5\)/);
  assert.match(query.sql, /scheduled_start_at < \(\$4::date::timestamp without time zone AT TIME ZONE \$5\)/);
  assert.doesNotMatch(query.sql, /LIMIT 500|customer_name|customer_email/);
  assert.deepEqual(summary.scope, { tenantSlug: 'barber', locationSlug: 'ayala', timezone: 'Asia/Manila' });
  assert.equal(summary.from, '2026-11-29');
  assert.equal(summary.to, '2026-12-01');
  assert.equal(summary.daily.length, 2);
  assert.equal(summary.daily[0].queueTicketsServed, 0);
  assert.equal(summary.daily[1].bookingRequestsCreated, 3);
  assert.equal(summary.totals.bookingsActiveConfirmedForScheduledDate, 4);
});

test('summary keeps >500 aggregate records and empty results distinct', async () => {
  const date = '2026-11-30';
  const populated = await getVendorReportsSummary({ tenant, location, from: date, to: '2026-12-01', client: {
    async query() { return { rows: [{ date, queue_tickets_served: 601, queue_services_completed: 530,
      booking_requests_created: 801, bookings_active_confirmed: 700, bookings_completed: 600 }] }; }
  } });
  assert.equal(populated.totals.queueTicketsServed, 601);
  assert.equal(populated.totals.bookingRequestsCreated, 801);
  const empty = await getVendorReportsSummary({ tenant, location, from: date, to: '2026-12-01', client: {
    async query() { return { rows: [] }; }
  } });
  assert.equal(empty.daily.length, 1);
  assert.equal(empty.totals.queueTicketsServed, 0);
  assert.equal(empty.totals.bookingsCompletedForScheduledDate, 0);
});

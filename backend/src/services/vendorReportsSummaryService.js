const db = require('../config/db');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 90;

function invalidRange() {
  return Object.assign(new Error('Choose a valid report range of 1 to 90 location-local days.'), {
    statusCode: 400,
    code: 'INVALID_REPORT_RANGE'
  });
}

function parseLocalDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalidRange();
  const instant = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== value) throw invalidRange();
  return instant;
}

function parseRange(from, to) {
  const start = parseLocalDate(from);
  const end = parseLocalDate(to);
  const days = (end - start) / DAY_MS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw invalidRange();
  return { from, to, start, days };
}

function emptyDay(date) {
  return {
    date,
    queueTicketsServed: 0,
    queueServicesCompleted: 0,
    bookingRequestsCreated: 0,
    bookingsActiveConfirmedForScheduledDate: 0,
    bookingsCompletedForScheduledDate: 0
  };
}

// Queue metrics are assigned to their queue date. Booking requests use local
// creation date; booking outcomes are current status grouped by scheduled date.
// A booking status transition date cannot be reconstructed from this schema.
const SUMMARY_SQL = `
  WITH report_rows AS (
    SELECT to_date(queue_date_key, 'YYYYMMDD') AS local_date,
      COUNT(*) FILTER (WHERE served_at IS NOT NULL)::int AS queue_tickets_served,
      COUNT(*) FILTER (WHERE service_outcome = 'completed' AND service_ended_at IS NOT NULL)::int AS queue_services_completed,
      0::int AS booking_requests_created,
      0::int AS bookings_active_confirmed,
      0::int AS bookings_completed
    FROM tickets
    WHERE tenant_id = $1 AND location_id = $2
      AND queue_date_key >= to_char($3::date, 'YYYYMMDD')
      AND queue_date_key < to_char($4::date, 'YYYYMMDD')
    GROUP BY queue_date_key
    UNION ALL
    SELECT (created_at AT TIME ZONE $5)::date, 0, 0, COUNT(*)::int, 0, 0
    FROM bookings
    WHERE tenant_id = $1 AND location_id = $2
      AND created_at >= ($3::date::timestamp without time zone AT TIME ZONE $5)
      AND created_at < ($4::date::timestamp without time zone AT TIME ZONE $5)
    GROUP BY (created_at AT TIME ZONE $5)::date
    UNION ALL
    SELECT (scheduled_start_at AT TIME ZONE $5)::date, 0, 0, 0,
      COUNT(*) FILTER (WHERE status IN ('confirmed', 'rescheduled'))::int,
      COUNT(*) FILTER (WHERE status IN ('completed', 'reviewed'))::int
    FROM bookings
    WHERE tenant_id = $1 AND location_id = $2
      AND scheduled_start_at >= ($3::date::timestamp without time zone AT TIME ZONE $5)
      AND scheduled_start_at < ($4::date::timestamp without time zone AT TIME ZONE $5)
    GROUP BY (scheduled_start_at AT TIME ZONE $5)::date
  )
  SELECT local_date::text AS date,
    SUM(queue_tickets_served)::int AS queue_tickets_served,
    SUM(queue_services_completed)::int AS queue_services_completed,
    SUM(booking_requests_created)::int AS booking_requests_created,
    SUM(bookings_active_confirmed)::int AS bookings_active_confirmed,
    SUM(bookings_completed)::int AS bookings_completed,
    clock_timestamp() AS observed_at
  FROM report_rows GROUP BY local_date ORDER BY local_date ASC
`;

async function getVendorReportsSummary({ tenant, location, from, to, client = db.pool }) {
  const range = parseRange(from, to);
  const timezone = location.timezone;
  const rows = (await client.query(SUMMARY_SQL, [tenant._id, location._id, from, to, timezone])).rows;
  const byDate = new Map(rows.map((row) => [row.date, row]));
  const daily = Array.from({ length: range.days }, (_, index) => {
    const date = new Date(range.start + index * DAY_MS).toISOString().slice(0, 10);
    const row = byDate.get(date);
    return row ? {
      date,
      queueTicketsServed: Number(row.queue_tickets_served),
      queueServicesCompleted: Number(row.queue_services_completed),
      bookingRequestsCreated: Number(row.booking_requests_created),
      bookingsActiveConfirmedForScheduledDate: Number(row.bookings_active_confirmed),
      bookingsCompletedForScheduledDate: Number(row.bookings_completed)
    } : emptyDay(date);
  });
  const totals = daily.reduce((sum, day) => {
    for (const key of Object.keys(sum)) sum[key] += day[key];
    return sum;
  }, Object.fromEntries(Object.keys(emptyDay('')).filter((key) => key !== 'date').map((key) => [key, 0])));
  return {
    scope: { tenantSlug: tenant.slug, locationSlug: location.slug, timezone },
    from,
    to,
    asOf: rows[0]?.observed_at || new Date(),
    daily,
    totals
  };
}

module.exports = { getVendorReportsSummary, parseRange };

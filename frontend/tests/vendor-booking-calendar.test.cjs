require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const { bookingLocalizer, rangeFor, weekHasOffsetChange } = require('../src/vendor/booking/bookingCalendarLocalizer.ts');
const { intersectCalendarRange } = require('../src/vendor/booking/bookingCalendarDates.ts');
const { loadBookingCalendarPages } = require('../src/vendor/booking/bookingCalendarData.ts');

test('calendar uses the location timezone and preserves global moment timezone', () => {
  const before = moment.defaultZone;
  const ny = bookingLocalizer('America/New_York');
  const manila = bookingLocalizer('Asia/Manila');
  const instant = new Date('2026-03-08T07:30:00Z');
  assert.equal(ny.format(instant, 'YYYY-MM-DD HH:mm'), '2026-03-08 03:30');
  assert.equal(manila.format(instant, 'YYYY-MM-DD HH:mm'), '2026-03-08 15:30');
  assert.equal(ny.getMinutesFromMidnight(instant), 150);
  assert.equal(ny.getSlotDate(instant, 150, 0).toISOString(), '2026-03-08T07:30:00.000Z');
  const fall = new Date('2026-11-01T07:30:00Z');
  assert.equal(ny.format(fall, 'YYYY-MM-DD HH:mm'), '2026-11-01 02:30');
  assert.equal(ny.getMinutesFromMidnight(fall), 210);
  assert.equal(ny.getSlotDate(fall, 210, 0).toISOString(), '2026-11-01T07:30:00.000Z');
  for (const day of [instant, fall]) {
    const slots = Array.from({ length: 12 }, (_, i) => ny.getSlotDate(day, 0, i * 30).getTime());
    assert.ok(slots.every((slot, i) => i === 0 || slot > slots[i - 1]));
  }
  assert.equal(weekHasOffsetChange(instant, 'America/New_York'), true);
  assert.equal(weekHasOffsetChange(fall, 'America/New_York'), true);
  assert.equal(weekHasOffsetChange(instant, 'Asia/Manila'), false);
  assert.equal(weekHasOffsetChange(new Date('2026-03-17T12:00:00Z'), 'America/New_York'), false);
  assert.equal(moment.defaultZone, before);
});

test('month, week, day and agenda ranges and filters use location-local dates', () => {
  const instant = new Date('2026-01-01T00:30:00Z');
  assert.deepEqual(rangeFor(instant, 'day', 'America/New_York'), ['2025-12-31', '2025-12-31']);
  assert.deepEqual(rangeFor(instant, 'month', 'America/New_York'), ['2025-11-30', '2026-01-03']);
  assert.deepEqual(rangeFor(instant, 'week', 'America/New_York'), ['2025-12-28', '2026-01-03']);
  assert.deepEqual(rangeFor(instant, 'agenda', 'America/New_York'), ['2025-12-31', '2026-01-30']);
  assert.deepEqual(intersectCalendarRange('2025-12-28','2026-01-03','2026-01-01',null), ['2026-01-01','2026-01-03']);
  assert.equal(intersectCalendarRange('2025-12-28','2026-01-03','2026-02-01',null), null);
});

test('calendar loads every page sequentially and rejects partial or changing results', async () => {
  const calls = [];
  const rows = await loadBookingCalendarPages(async page => {
    calls.push(page);
    return { bookings: Array.from({ length: 100 }, (_, i) => ({ id: `${page}-${i}` })), pagination: { page, pageSize: 100, totalPages: 11, totalItems: 1100 } };
  });
  assert.equal(rows.length, 1100);
  assert.deepEqual(calls, Array.from({length: 11}, (_, i) => i + 1));
  await assert.rejects(loadBookingCalendarPages(async page => {
    if (page === 2) throw new Error('network');
    return { bookings: [{ id: 'one' }], pagination: { page, pageSize: 1, totalPages: 2, totalItems: 2 } };
  }), /network/);
  await assert.rejects(loadBookingCalendarPages(async page => ({ bookings: [{ id: 'duplicate' }], pagination: { page, pageSize: 1, totalPages: 2, totalItems: 2 } })), /changed/);
  await assert.rejects(loadBookingCalendarPages(async page => ({ bookings: [], pagination: { page, pageSize: 100, totalPages: 101, totalItems: 10001 } })), /Narrow/);
});

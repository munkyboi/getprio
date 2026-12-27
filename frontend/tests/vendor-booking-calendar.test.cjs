process.env.TSX_TSCONFIG_PATH = require('node:path').resolve(__dirname, '../tsconfig.json');
require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const { bookingLocalizer, formatOffsetTime, rangeFor, weekHasOffsetChange } = require('../src/vendor/booking/bookingCalendarLocalizer.ts');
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
  assert.notEqual(formatOffsetTime(new Date('2026-11-01T05:30:00Z'), 'America/New_York'), formatOffsetTime(new Date('2026-11-01T06:30:00Z'), 'America/New_York'));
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

test('agenda remains selectable when a DST-transition week is rendered as agenda', () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const { QueryClient, QueryClientProvider } = require('@tanstack/react-query');
  const wrapper = require.resolve('../src/vendor/components/shadcn-big-calendar/shadcn-big-calendar.ts');
  const original = require.cache[wrapper];
  const oldCss = require.extensions['.css'];
  let captured;
  require.extensions['.css'] = () => {};
  require.cache[wrapper] = { id: wrapper, filename: wrapper, loaded: true, exports: { __esModule: true, default: props => { captured = props; return null; } } };
  try {
    const { BookingCalendar } = require('../src/vendor/booking/BookingCalendar.tsx');
    const selected = [], opened = [];
    const client = new QueryClient();
    renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, React.createElement(BookingCalendar, {
      token: 'synthetic', tenantSlug: 'test', locationSlug: 'test', timeZone: 'America/New_York', search: '', status: 'all', filterFrom: '2030-01-01', filterTo: '2030-01-31',
      initialView: 'week', initialDate: '2026-03-08', onOpen: id => opened.push(id), onCalendarStateChange: (view, date) => selected.push([view, date]),
    })));
    const calendarQuery = client.getQueryCache().getAll().find(query => query.queryKey[0] === 'vendor-booking-calendar');
    assert.deepEqual(calendarQuery.queryKey.slice(-2), ['2026-03-08', '2026-03-14']);
    assert.equal(captured.view, 'agenda');
    assert.equal(captured.length, 6);
    assert.notEqual(captured.formats.agendaTimeFormat(new Date('2026-11-01T05:30:00Z')), captured.formats.agendaTimeFormat(new Date('2026-11-01T06:30:00Z')));
    const toolbar = captured.components.toolbar({ label: 'test', view: 'agenda', onNavigate() {}, onView() { throw new Error('underlying agenda handler must not suppress the choice'); } });
    assert.equal(toolbar.props.view, 'week');
    toolbar.props.onView('agenda');
    assert.deepEqual(selected, [['agenda', '2026-03-08']]);
    const event = { title: 'Customer · Service', booking: { id: 'booking-1' } };
    const wrapped = captured.components.eventWrapper({ event, children: React.createElement('div', { role: 'button', tabIndex: 0 }) });
    assert.equal(wrapped.props.role, 'button');
    assert.equal(wrapped.props.tabIndex, 0);
    wrapped.props.onKeyDown({ key: 'Enter', preventDefault() {} });
    wrapped.props.onKeyDown({ key: ' ', preventDefault() {} });
    const agendaButton = captured.components.agenda.event({ event });
    assert.equal(agendaButton.type, 'button');
    agendaButton.props.onClick({ stopPropagation() {} });
    assert.deepEqual(opened, ['booking-1', 'booking-1', 'booking-1']);
  } finally {
    if (original) require.cache[wrapper] = original; else delete require.cache[wrapper];
    if (oldCss) require.extensions['.css'] = oldCss; else delete require.extensions['.css'];
  }
});

test('calendar status tones match booking badges and keep an explicit label', () => {
  const { bookingCalendarStatus } = require('../src/vendor/booking/bookingCalendarStatus.ts');
  for (const [status, tone] of [['confirmed','success'], ['pending','warning'], ['disputed','warning'], ['rescheduled','info'], ['canceled','destructive'], ['missed','destructive'], ['unfulfilled','destructive'], ['completed','secondary'], ['reviewed','secondary'], ['future-status','secondary']]) {
    assert.deepEqual(bookingCalendarStatus({ status }), { tone, label: status });
  }
  assert.deepEqual(bookingCalendarStatus({ status: 'pending', expiredAt: '2026-01-01' }), { tone: 'destructive', label: 'expired' });
  assert.deepEqual(bookingCalendarStatus({ status: 'canceled', noShowAt: '2026-01-01' }), { tone: 'destructive', label: 'no-show' });
  assert.deepEqual(bookingCalendarStatus({ status: '' }), { tone: 'secondary', label: 'unknown' });
});

test('overflow focus target keeps its weekday when other controls are added or removed', () => {
  const oldCss = require.extensions['.css'];
  const originalStyle = global.getComputedStyle;
  require.extensions['.css'] = () => {};
  try {
    const { showMoreColumn } = require('../src/vendor/booking/BookingCalendar.tsx');
    const row = { getBoundingClientRect: () => ({ left: 10, width: 700 }) };
    const button = left => ({ getBoundingClientRect: () => ({ left, width: 40 }) });
    global.getComputedStyle = () => ({ direction: 'ltr' });
    const targetColumn = showMoreColumn(row, button(425));
    assert.equal(targetColumn, 4);
    assert.equal([button(25), button(425), button(625)].find(item => showMoreColumn(row, item) === targetColumn).getBoundingClientRect().left, 425);
    assert.equal([button(25), button(625)].find(item => showMoreColumn(row, item) === targetColumn), undefined);
    global.getComputedStyle = () => ({ direction: 'rtl' });
    assert.equal(showMoreColumn(row, button(425)), 2);
  } finally {
    global.getComputedStyle = originalStyle;
    if (oldCss) require.extensions['.css'] = oldCss; else delete require.extensions['.css'];
  }
});

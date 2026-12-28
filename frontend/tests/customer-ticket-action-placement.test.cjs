require('tsx/cjs');
require.extensions['.css'] = () => {};
for (const extension of ['.svg', '.png']) {
  require.extensions[extension] = (module, filename) => { module.exports = filename; };
}

const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter } = require('react-router-dom');
const { TicketView } = require('../src/customer/pages/CustomerTicketDetailsPage.tsx');
const { formatBookingScheduleDateTime } = require('../src/utils/dates.ts');

function render(ticket, {
  canJoinAgain = false,
  canCancelTicket = false,
  customerAuthenticated = true,
  guestRegistrationAvailable = !customerAuthenticated,
  linkedBookingReference = null,
  queueState = { label: 'Open', message: '' },
  emailDeliveryFallback = false,
  waitingCount = 2,
  queueType,
} = {}) {
  const snapshot = {
    focusTicket: ticket && { id: 'ticket-1', ticketNumber: 'A1', customerName: 'A Customer', lookupCode: 'LOOKUP', ...ticket },
    stats: { waitingCount },
    tenant: { name: 'A Vendor' },
    location: { name: 'Main location', queueType },
  };
  const model = {
    snapshot,
    error: '',
    businessName: 'A Vendor',
    locationName: 'Main location',
    backLink: '/queue',
    vendorDetailsPath: '/vendors/a-vendor',
    joinPath: '/join/a-vendor',
    canJoinAgain,
    canCancelTicket,
    queueState,
    emailDeliveryFallback,
    queueRatingComment: '',
    queueRatingStars: 0,
    queueRatingOpen: false,
    queueRatingSubmitting: false,
    queueRatingStatus: { eligible: true, rating: null },
    customerAuthenticated,
    guestRegistrationAvailable,
    registrationState: { redirectTo: "/tickets/fixture/LOOKUP", claimLookupCode: "LOOKUP" },
    linkedBookingReference,
    ticketBarcode: React.createElement('span', null, 'Arrival barcode'),
    setQueueRatingOpen() {},
    setCancelConfirmOpen() {},
  };
  return renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(TicketView, { model })));
}

test('booking reference aligns with ticket fields and links only with an authenticated booking ID', () => {
  const ticket = { status: 'waiting', linkedBookingId: '9007199254740993' };
  const linked = render(ticket, { linkedBookingReference: 'BK-123' });
  assert.match(linked, /<dl class="ticket-native-fields">[\s\S]*<dt>Booking reference<\/dt><dd><a[^>]*href="\/account\/bookings\/9007199254740993"[^>]*>BK-123<\/a><\/dd><\/div><\/dl>/);
  const guest = render(ticket, { customerAuthenticated: false, linkedBookingReference: 'BK-123' });
  assert.match(guest, /<dt>Booking reference<\/dt><dd>BK-123<\/dd>/);
  assert.doesNotMatch(guest, /href="\/account\/bookings\//);
  const legacy = render({ status: 'waiting' }, { linkedBookingReference: 'BK-123' });
  assert.match(legacy, /<dt>Booking reference<\/dt><dd>BK-123<\/dd>/);
  assert.doesNotMatch(legacy, /href="\/account\/bookings\//);
});

test('gray queue summary has no information icon or horizontal divider', () => {
  const html = render({ status: 'waiting' });
  assert.match(html, /<section class="ticket-native-status" aria-label="Current queue"><div><dl>/);
  assert.doesNotMatch(html, /ticket-native-service/);
  assert.match(html, /customer-ticket-secondary-actions[^>]*>.*Refresh ticket/s);
});

test('served tickets hide the current queue notice and keep the served confirmation', () => {
  const queueState = { label: 'Not open yet', message: 'Staff have not opened today’s queue.' };
  const html = render({ status: 'served' }, { queueState, emailDeliveryFallback: true });
  assert.match(html, /<strong>Served<\/strong><p>Your service has been completed\.<\/p>/);
  assert.doesNotMatch(html, /Not open yet|Staff have not opened/);
  assert.match(html, /Email updates are not confirmed for this ticket/);
});

test('active tickets keep the current queue notice', () => {
  const queueState = { label: 'Not open yet', message: 'Staff have not opened today’s queue.' };
  for (const [ticket, label] of [
    [{ status: 'waiting' }, 'Waiting'],
    [{ status: 'called' }, 'Called'],
    [{ status: 'called', serviceOutcome: 'completed' }, 'Called'],
    [{ status: 'called', customerConfirmedAt: '2026-12-28T04:00:00Z' }, 'On site'],
    [{ status: 'called', serviceStartedAt: '2026-12-28T04:02:00Z' }, 'In service'],
  ]) {
    const html = render(ticket, { queueState });
    assert.ok(html.includes(`<strong>${label}</strong>`));
    assert.match(html, /<strong>Not open yet<\/strong><p>Staff have not opened today’s queue\.<\/p>/);
  }
});

test('inactive tickets keep their own status and hide the current queue notice', () => {
  const queueState = { label: 'Not open yet', message: 'Staff have not opened today’s queue.' };
  const serviceEndedAt = '2026-12-28T04:24:00Z';
  for (const [ticket, label] of [
    [{ status: 'cancelled' }, 'Cancelled'],
    [{ status: 'skipped' }, 'Skipped'],
    [{ status: 'expired' }, 'Expired'],
    [{ status: 'pending_carry_over' }, 'Saved for carry-over'],
    [{ status: 'unserved' }, 'Unserved'],
    [{ status: 'called', serviceEndedAt, serviceOutcome: 'interrupted' }, 'Service interrupted'],
    [{ status: 'called', serviceEndedAt, serviceOutcome: 'completed' }, 'Served'],
    [{ status: 'unknown' }, 'Status unavailable'],
  ]) {
    const html = render(ticket, { queueState });
    assert.ok(html.includes(`<strong>${label}</strong>`));
    assert.doesNotMatch(html, /Not open yet|Staff have not opened/);
  }
  assert.doesNotMatch(render(null, { queueState }), /Not open yet|Staff have not opened/);
});

function ticketDetails(html) {
  const fields = html.match(/<dl class="ticket-native-fields">([\s\S]*?)<\/dl>/);
  assert.ok(fields, 'ticket details must render');
  return Array.from(fields[1].matchAll(/<dt>([^<]*)<\/dt><dd[^>]*>([^<]*)<\/dd>/g),
    ([, label, value]) => [label, value]);
}

test('ticket details show total waiting and the Current queue card shows people ahead', () => {
  for (const [position, waitingCount, peopleAhead] of [[2, 2, 1], [2, 4, 1], [4, 4, 3], [1, 4, 'You&#x27;re next in line']]) {
    const html = render({ status: 'waiting', position }, { waitingCount });
    const details = Object.fromEntries(ticketDetails(html));
    assert.equal(details.Position, `#${position}`);
    assert.equal(details['Waiting now'], String(waitingCount));
    assert.equal(Object.hasOwn(details, 'People ahead'), false);
    const card = html.match(/<section class="ticket-native-status"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(card?.includes(`<dt>People ahead</dt><dd>${peopleAhead}</dd>`));
    assert.doesNotMatch(card, /<dt>Waiting now<\/dt>/);
  }
});

test('people ahead is unavailable without a valid active waiting position', () => {
  for (const position of [undefined, null, 0, -1, 1.5, '4', Number.MAX_SAFE_INTEGER + 1]) {
    const html = render({ status: 'waiting', position });
    assert.match(html, /<dt>People ahead<\/dt><dd>Unavailable<\/dd>/);
  }
  assert.match(render({ status: 'pending_carry_over', position: 1 }), /<dt>People ahead<\/dt><dd>Unavailable<\/dd>/);
  for (const [waitingCount, label] of [[null, 'Not available'], [0, '0']]) {
    const html = render({ status: 'waiting', position: null }, { waitingCount });
    assert.equal(Object.fromEntries(ticketDetails(html))['Waiting now'], label);
  }
  const skipped = render({ status: 'skipped', position: 4 });
  assert.match(skipped, /<dt>Waiting now<\/dt><dd class="customer-ticket-muted-value">--<\/dd>/);
  assert.doesNotMatch(skipped, /<dt>People ahead<\/dt>/);
});

test('Called and On site tickets share the service layout and keep their own status and actions', () => {
  const joinedAt = '2026-12-28T03:40:00Z';
  for (const [label, customerConfirmedAt] of [['Called', undefined], ['On site', '2026-12-28T04:00:00Z']]) {
    const html = render({
      status: 'called', joinedAt, customerConfirmedAt, serviceCounterName: '  Counter A  ', estimatedWaitMinutes: 45, position: 1,
    });
    assert.deepEqual(ticketDetails(html), [
      ['Joined', formatBookingScheduleDateTime(joinedAt)],
      ['Waiting now', '2'],
      ['Location', 'Main location'],
    ]);
    assert.ok(html.includes(`<strong>${label}</strong>`));
    assert.equal(html.includes('Show QR pass'), label === 'Called');
    assert.match(html, /<dt>Serviced<\/dt><dd>--<\/dd>/);
    assert.match(html, /<dt>Service duration<\/dt><dd>--<\/dd>/);
    if (label === 'Called') {
      assert.match(html, /<p>Please show your confirmation QR at Counter A\.<\/p>/);
      assert.doesNotMatch(html, /<p>Your service will begin shortly\.<\/p>/);
    } else {
      assert.match(html, /<p>Your service will begin shortly\.<\/p>/);
      assert.doesNotMatch(html, /Please show your confirmation QR/);
    }
    assert.doesNotMatch(html, /<dt>(Position|Estimated wait|People ahead)<\/dt>|<p>Currently serving |You are currently being served\./);
  }
});

test('Called tickets direct customers to staff when a usable counter name is absent', () => {
  for (const serviceCounterName of [undefined, null, '  ', 17]) {
    const html = render({ status: 'called', serviceCounterName });
    assert.match(html, /<p>Please show your confirmation QR to staff\.<\/p>/);
    assert.match(html, /Show QR pass/);
  }
});

test('in-service tickets hide position and wait and show recorded timings in the queue card', (t) => {
  const joinedAt = '2026-12-28T03:40:00Z';
  const serviceStartedAt = '2026-12-28T04:00:00Z';
  t.mock.method(Date, 'now', () => Date.parse('2026-12-28T05:14:30Z'));
  const html = render({ status: 'called', joinedAt, serviceStartedAt, estimatedWaitMinutes: 45, position: 1 });
  const serviced = formatBookingScheduleDateTime(serviceStartedAt);
  assert.deepEqual(ticketDetails(html), [
    ['Joined', formatBookingScheduleDateTime(joinedAt)],
    ['Waiting now', '2'],
    ['Location', 'Main location'],
  ]);
  assert.ok(html.includes(`<dt>Serviced</dt><dd>${serviced}</dd>`));
  assert.match(html, /<dt>Service duration<\/dt><dd>1 hour 14 mins<\/dd>/);
  assert.match(html, /<p>You are currently being served\.<\/p>/);
  assert.doesNotMatch(html, /<dt>(Position|Estimated wait|People ahead)<\/dt>|<p>Currently serving |ticket-served-watermark/);
});

test('in-service details show unavailable timing for missing, invalid, and future starts', (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-28T04:00:00Z'));
  for (const serviceStartedAt of [null, 'invalid', '2026-12-28T04:01:00Z']) {
    const html = render({ status: 'called', queueLifecycle: { version: 1, state: 'in_service' }, serviceStartedAt });
    assert.match(html, /<dt>Serviced<\/dt><dd>Not available<\/dd>/);
    assert.match(html, /<dt>Service duration<\/dt><dd>Not available<\/dd>/);
    assert.match(html, /<p>You are currently being served\.<\/p>/);
  }
});

test('simple waiting tickets display the wait and own service estimates separately', () => {
  const html = render({ status: 'waiting', position: 4, estimatedWaitMinutes: 50, estimatedServiceMinutes: 25 });
  const details = Object.fromEntries(ticketDetails(html));
  assert.equal(details['Estimated wait'], '50 min');
  assert.equal(details['Estimated service time'], '25 min');

  const first = Object.fromEntries(ticketDetails(render({ status: 'waiting', position: 1, estimatedWaitMinutes: 0 })));
  assert.equal(first['Estimated wait'], '0 min');
  assert.equal(first['Estimated service time'], 'Not available');
});

test('unpositioned simple tickets show unavailable estimates and other queue types keep their existing details', () => {
  const unpositioned = render({
    status: 'waiting', position: null, estimatedWaitMinutes: 0, estimatedServiceMinutes: Number.NaN,
  });
  const details = Object.fromEntries(ticketDetails(unpositioned));
  assert.equal(details['Estimated wait'], 'Not available');
  assert.equal(details['Estimated service time'], 'Not available');
  assert.match(unpositioned, /<dt>Estimated wait<\/dt><dd>Unavailable<\/dd>/);

  for (const queueType of ['resource', 'workflow']) {
    const existing = Object.fromEntries(ticketDetails(render({
      status: 'waiting', position: 4, estimatedWaitMinutes: 60, estimatedServiceMinutes: 25,
    }, { queueType })));
    assert.equal(existing['Estimated wait'], '60 min');
    assert.equal(Object.hasOwn(existing, 'Estimated service time'), false);
  }
});

test('served details report actual waiting and service time in order', () => {
  const joinedAt = '2026-12-28T02:36:00Z';
  const serviceStartedAt = '2026-12-28T04:00:00Z';
  const serviceEndedAt = '2026-12-28T04:24:00Z';
  const servedAt = '2026-12-28T04:25:00Z';
  const html = render({ status: 'served', joinedAt, serviceStartedAt, serviceEndedAt, servedAt });
  assert.deepEqual(ticketDetails(html), [
    ['Joined', formatBookingScheduleDateTime(joinedAt)],
    ['Served', formatBookingScheduleDateTime(servedAt)],
    ['Queue waiting time', '1 hour 24 mins'],
    ['Service time', '24 mins'],
  ]);
  assert.match(html, /class="ticket-served-watermark"/);
  assert.doesNotMatch(html, /<dt>(People ahead|Serviced|Service duration)<\/dt>/);
});

test('served details handle old and invalid timing without inventing durations', () => {
  const serviceStartedAt = '2026-12-28T04:00:00Z';
  const serviceEndedAt = '2026-12-28T04:01:00Z';
  assert.deepEqual(ticketDetails(render({
    status: 'served', joinedAt: '2026-12-28T04:02:00Z', serviceStartedAt, serviceEndedAt, servedAt: 'invalid',
  })).slice(1), [
    ['Served', formatBookingScheduleDateTime(serviceEndedAt)],
    ['Queue waiting time', 'Not available'],
    ['Service time', '1 min'],
  ]);
  assert.deepEqual(ticketDetails(render({
    status: 'served', joinedAt: '2026-12-28T04:00:00Z', servedAt: serviceEndedAt,
  })).slice(1), [
    ['Served', formatBookingScheduleDateTime(serviceEndedAt)],
    ['Queue waiting time', 'Not available'],
    ['Service time', 'Not available'],
  ]);
});

test('a completed outcome without an end timestamp retains Called details', () => {
  const html = render({ status: 'called', serviceOutcome: 'completed' });
  assert.deepEqual(ticketDetails(html).map(([label]) => label), [
    'Joined', 'Waiting now', 'Location',
  ]);
  assert.match(html, /<strong>Called<\/strong>/);
  assert.doesNotMatch(html, /class="ticket-served-watermark"/);
});

function actionTag(html, label) {
  const position = html.indexOf(label);
  assert.notEqual(position, -1, `${label} must render`);
  const button = html.lastIndexOf('<button', position);
  const anchor = html.lastIndexOf('<a', position);
  const start = Math.max(button, anchor);
  return html.slice(start, html.indexOf('>', start) + 1);
}

const isDisabled = tag => /\sdisabled(?:\s|=|>)/.test(tag);

test('nonterminal tickets outside Called hide both queue actions while keeping Refresh ticket', () => {
  for (const ticket of [
    { status: 'waiting' },
    { status: 'pending_carry_over' },
    { status: 'called', customerConfirmedAt: '2026-12-04T00:00:00Z' },
    { status: 'called', serviceStartedAt: '2026-12-04T00:01:00Z' },
    { status: 'called', queueLifecycle: { version: 1, state: 'in_service' } },
    { status: 'in_service' },
    { status: 'unknown' },
    null,
  ]) {
    const html = render(ticket, { canJoinAgain: true });
    assert.doesNotMatch(html, /Join again|Show QR pass|customer-ticket-primary-actions/);
    assert.equal(isDisabled(actionTag(html, 'Refresh ticket')), false);
  }
});

test('Called tickets offer a QR pass only when the underlying pass is usable', () => {
  const called = render({ status: 'called' }, { canJoinAgain: true });
  assert.equal(isDisabled(actionTag(called, 'Show QR pass')), false);
  assert.equal((called.match(/Show QR pass/g) || []).length, 1);
  assert.doesNotMatch(called, /Join again/);

  const unavailable = render({ status: 'called', serviceOutcome: 'completed' });
  assert.equal(isDisabled(actionTag(unavailable, 'Show QR pass')), true);
});

test('waiting tickets keep Cancel ticket without showing a QR pass', () => {
  const html = render({ status: 'waiting' }, { canCancelTicket: true });
  assert.match(html, /Cancel ticket/);
  assert.doesNotMatch(html, /Join again|Show QR pass/);
});

test('active guest ticket keeps only the account action and Refresh ticket', () => {
  const html = render({ status: 'called', customerConfirmedAt: '2026-12-04T00:00:00Z' }, { canJoinAgain: true, customerAuthenticated: false });
  assert.match(html, /Still not a member of GetPrio\? <a[^>]*aria-haspopup="dialog"[^>]*href="\/register\/customer"[^>]*>Create an account now<\/a>/);
  assert.doesNotMatch(render({ status: 'called' }), /Create an account now/);
  assert.doesNotMatch(render({ status: 'called' }, { customerAuthenticated: false, guestRegistrationAvailable: false }), /Create an account now/);
  assert.doesNotMatch(render(null, { customerAuthenticated: false }), /Create an account now/);
  assert.match(html, /Refresh ticket/);
  assert.doesNotMatch(html, /Join again|Show QR pass/);
});

test('terminal Join again is centered beside Refresh and keeps eligible or disabled behavior', () => {
  const serviceEndedAt = '2026-12-04T00:01:00Z';
  for (const ticket of [
    ...['served', 'skipped', 'cancelled', 'expired', 'unserved'].map(status => ({ status })),
    { status: 'unserved', statusReason: 'service_interrupted' },
    { status: 'called', serviceEndedAt, serviceOutcome: 'completed' },
    { status: 'called', serviceEndedAt, serviceOutcome: 'interrupted' },
  ]) {
    for (const canJoinAgain of [true, false]) {
      const html = render(ticket, { canJoinAgain, queueState: canJoinAgain ? undefined : { label: 'Closed', message: 'Queue is closed.' } });
      const expectedJoin = canJoinAgain || ticket.status === 'served' || ticket.status === 'skipped';
      assert.equal((html.match(/Join again/g) || []).length, expectedJoin ? 1 : 0);
      if (expectedJoin) {
        assert.match(html, /customer-ticket-secondary-actions[^>]*>.*Refresh ticket.*Join again/s);
        const joinAction = actionTag(html, 'Join again');
        if (canJoinAgain) assert.match(joinAction, /href="\/join\/a-vendor"/);
        else assert.equal(isDisabled(joinAction), true);
      }
      assert.doesNotMatch(html, /Show QR pass/);
      if (ticket.status === 'served') assert.match(html, /Rate vendor/);
      else assert.doesNotMatch(html, /customer-detail-sticky-actions/);
    }
  }
});

test('guest registration uses a persistent submit and confirms dirty drawer dismissal', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = path.resolve(__dirname, '../src/customer');
  const ticket = fs.readFileSync(path.join(src, 'pages/CustomerTicketDetailsPage.tsx'), 'utf8');
  const form = fs.readFileSync(path.join(src, 'components/CustomerFallbackPresentations.tsx'), 'utf8');
  const drawer = fs.readFileSync(path.join(src, 'components/details/ControlledDrawer.tsx'), 'utf8');

  assert.match(ticket, /footer=\{model\.accountCreated \? undefined : <Button\s+form=\{formId\}\s+type="submit"/);
  assert.match(form, /<form id=\{formId\}[^>]*onSubmit=\{m\.handleSubmit\}/);
  assert.match(form, /formId \? null : <Button type="submit"/);
  assert.match(form, /setValue\('phone'[^\n]*shouldDirty:true/);
  assert.match(ticket, /if \(model\.accountCreated \|\| !isDirty\) return true;\s*setDiscard\(true\);\s*return false;/);
  assert.match(ticket, /title="Discard unsaved changes\?"/);
  assert.match(drawer, /!v && \(busy \|\| canClose\?\.\(\) === false\)/);
});

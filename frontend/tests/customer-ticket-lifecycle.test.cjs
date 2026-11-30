require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  customerTicketStatus,
  customerArrivalPassAvailable,
  customerArrivalPassShouldClose,
} = require('../src/customer/utils/customerTicketStatus.ts');

const called = { id: 'ticket-a', status: 'called' };

test('arrival confirmation reads On site and service start takes precedence', () => {
  const onSite = { ...called, customerConfirmedAt: '2026-11-29T08:00:00Z' };
  assert.deepEqual(customerTicketStatus(onSite), {
    key: 'confirmed',
    label: 'On site',
    message: 'Your arrival is confirmed. Please wait for staff to begin service.',
  });
  assert.equal(customerTicketStatus({ ...onSite, serviceStartedAt: '2026-11-29T08:01:00Z' }).key, 'in_service');
  assert.equal(customerTicketStatus({ ...onSite, queueLifecycle: { version: 1, state: 'in_service' } }).key, 'in_service');
  assert.equal(customerTicketStatus({ ...onSite, status: 'served', serviceEndedAt: '2026-11-29T09:00:00Z' }).key, 'served');
});

test('arrival pass is eligible only before arrival or service begins', () => {
  for (const status of ['waiting', 'called', 'pending_carry_over']) {
    assert.equal(customerArrivalPassAvailable({ ...called, status }), true);
  }
  for (const status of ['skipped', 'served', 'cancelled', 'expired', 'unserved']) {
    assert.equal(customerArrivalPassAvailable({ ...called, status }), false);
  }
  for (const change of [
    { customerConfirmedAt: '2026-11-29T08:00:00Z' },
    { serviceStartedAt: '2026-11-29T08:00:00Z' },
    { serviceEndedAt: '2026-11-29T08:00:00Z' },
    { serviceOutcome: 'completed' },
    { queueLifecycle: { version: 1, state: 'in_service' } },
  ]) {
    assert.equal(customerArrivalPassAvailable({ ...called, ...change }), false);
  }
});

test('open dialog closes for a changed or missing ticket and every ineligible transition', () => {
  assert.equal(customerArrivalPassShouldClose('ticket-a', called), false);
  assert.equal(customerArrivalPassShouldClose('ticket-a', { ...called, id: 'ticket-b' }), true);
  assert.equal(customerArrivalPassShouldClose('ticket-a', null), true);
  assert.equal(customerArrivalPassShouldClose(null, null), false);
  for (const change of [
    { customerConfirmedAt: '2026-11-29T08:00:00Z' },
    { serviceStartedAt: '2026-11-29T08:00:00Z' },
    { status: 'skipped' },
    { status: 'served' },
  ]) {
    assert.equal(customerArrivalPassShouldClose('ticket-a', { ...called, ...change }), true);
  }
});

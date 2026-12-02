const test = require('node:test');
const assert = require('node:assert/strict');
const booking = require('../src/services/bookingService');
const {scheduledIntervals} = require('../src/services/bookingScheduledCapacityV4');

const start = '2030-11-30T10:00:00.000Z';
const services = [
  { _id: '27', name: 'Court rental', slug: 'court-rental', priceAmountCents: 45000 },
  { _id: '28', name: 'Coaching', slug: 'coaching', priceAmountCents: 30000 }
];
const plan = {
  executionMode: 'sequential',
  items: services.map((service, sortOrder) => ({service, sortOrder, bookingQuantity: 1, durationMinutes: 60}))
};
const roots = [
  {serviceSelectionId: 'courts', serviceId: '27'},
  {serviceSelectionId: 'coaching', serviceId: '28'}
];

function leaf(selectionId, serviceSelectionId, durationMinutes, version = 2) {
  return {selectionId, serviceSelectionId, selectionKind: 'resource', durationMinutes,
    ...(version === null ? {} : {bookingScheduleVersion: version})};
}

function materialize(snapshot) {
  return booking.materializeComposedBookingPlanAt({
    plan: booking.applySelectionDurations(plan, snapshot), scheduledStartAt: start
  });
}

test('schedule-v2 sequential booking records match concurrent resources within each service stage', () => {
  const items = [leaf('court-1', 'courts', 60), leaf('court-2', 'courts', 60),
    leaf('coach', 'coaching', 30)];
  const snapshot = {executionMode: 'sequential', captured: {serviceSelections: roots, items}};
  const initial = materialize(snapshot);
  const locked = materialize(structuredClone(snapshot));
  const intervals = scheduledIntervals(items, start, 'sequential');
  const bundleItems = booking.snapshotBookingBundleItems(initial);

  assert.deepEqual(initial, locked);
  assert.equal(initial.scheduledEndAt.toISOString(), '2030-11-30T11:30:00.000Z');
  assert.deepEqual(bundleItems.map(item => [item.scheduledStartAt, item.scheduledEndAt]), [
    ['2030-11-30T10:00:00.000Z', '2030-11-30T11:00:00.000Z'],
    ['2030-11-30T11:00:00.000Z', '2030-11-30T11:30:00.000Z']
  ]);
  assert.deepEqual(bundleItems.map(item => item.priceAmountCents), [45000, 30000]);
  for (const [index, root] of roots.entries()) {
    const held = intervals.filter(interval => items.find(item => item.selectionId === interval.selectionId).serviceSelectionId === root.serviceSelectionId);
    assert.equal(initial.items[index].scheduledStartAt.getTime(), Math.min(...held.map(interval => interval.startsAt.getTime())));
    assert.equal(initial.items[index].scheduledEndAt.getTime(), Math.max(...held.map(interval => interval.endsAt.getTime())));
    assert.equal(initial.items[index].service.priceAmountCents, services[index].priceAmountCents);
  }
});

test('schedule-v2 service stage includes a longer nested extra in its persisted interval', () => {
  const items = [leaf('court-1', 'courts', 60),
    {...leaf('balls', 'courts', 90), selectionKind: 'extra', parentResourceSelectionId: 'court-1'},
    leaf('coach', 'coaching', 30)];
  const result = materialize({executionMode: 'sequential', captured: {serviceSelections: roots, items}});
  assert.deepEqual(result.items.map(item => item.scheduledEndAt.toISOString()), [
    '2030-11-30T11:30:00.000Z', '2030-11-30T12:00:00.000Z'
  ]);
  assert.equal(result.scheduledEndAt.toISOString(), '2030-11-30T12:00:00.000Z');
});

test('unmarked legacy sequential resources retain per-resource duration and parallel mode retains maximum', () => {
  const items = [leaf('court-1', 'courts', 60, null), leaf('court-2', 'courts', 60, null),
    leaf('coach', 'coaching', 30, null)];
  const captured = {serviceSelections: roots, items};
  assert.equal(materialize({executionMode: 'sequential', captured}).scheduledEndAt.toISOString(), '2030-11-30T12:30:00.000Z');
  assert.equal(materialize({executionMode: 'sequential', captured: {serviceSelections: roots,
    items: items.map(item => ({...item, bookingScheduleVersion: 1}))}}).scheduledEndAt.toISOString(), '2030-11-30T12:30:00.000Z');
  assert.equal(materialize({executionMode: 'parallel', captured}).scheduledEndAt.toISOString(), '2030-11-30T11:00:00.000Z');
});

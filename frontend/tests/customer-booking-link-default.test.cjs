require('tsx/cjs');
require.extensions['.css'] = () => {};

const test = require('node:test');
const assert = require('node:assert/strict');
const { getDefaultResourceBookingForLink } = require('../src/pages/BookingRequestPage.tsx');

const catalog = {
  contractVersion: 4,
  enabled: true,
  resourceServiceIds: ['court-id'],
  resourceServiceSlugs: ['court'],
  services: [],
};

test('direct fixed-price service links open ordinary booking even when resource booking exists', () => {
  assert.equal(getDefaultResourceBookingForLink(catalog, 'massage'), false);
});

test('direct resource service links and unlinked vendor booking retain resource defaults', () => {
  assert.equal(getDefaultResourceBookingForLink(catalog, 'court'), true);
  assert.equal(getDefaultResourceBookingForLink(catalog, ''), true);
});

test('disabled or absent resource catalogs never force resource booking', () => {
  assert.equal(getDefaultResourceBookingForLink({ ...catalog, enabled: false }, 'court'), false);
  assert.equal(getDefaultResourceBookingForLink({ ...catalog, resourceServiceIds: [] }, 'court'), false);
  assert.equal(getDefaultResourceBookingForLink(null, 'court'), false);
});

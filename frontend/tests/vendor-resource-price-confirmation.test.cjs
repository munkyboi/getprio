require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getResourceBookingPricePreview,
  confirmResourceBookingPrice,
} = require('../src/api/vendorDashboardCatalog.ts');
const {
  resourcePriceDraftMatchesPreview,
  canConfirmResourceBookingPrice,
  resourcePriceRuleLabel,
} = require('../src/vendor/servicePricingBasis.ts');

const preview = {
  pricingBasis: 'per_selected_resource_duration_unit',
  effectiveUnitCents: 45000,
  currency: 'PHP',
  durationMinutes: 60,
  expectedRevision: 'a'.repeat(64),
  supported: true,
  confirmationStatus: 'unconfirmed',
};

test('the review only matches the current saved basis, effective branch rate, and active location', () => {
  assert.equal(resourcePriceDraftMatchesPreview(preview, { pricingBasis: preview.pricingBasis, effectiveUnitCents: 45000, locationActive: true }), true);
  assert.equal(resourcePriceDraftMatchesPreview(preview, { pricingBasis: 'flat_per_booking', effectiveUnitCents: 45000, locationActive: true }), false);
  assert.equal(resourcePriceDraftMatchesPreview(preview, { pricingBasis: preview.pricingBasis, effectiveUnitCents: 90000, locationActive: true }), false);
  assert.equal(resourcePriceDraftMatchesPreview(preview, { pricingBasis: preview.pricingBasis, effectiveUnitCents: 45000, locationActive: false }), false);
  assert.equal(resourcePriceRuleLabel('flat_per_booking'), 'One service price per booking');
  assert.equal(resourcePriceRuleLabel(preview.pricingBasis), 'Per selected resource and duration unit');
});

test('confirmation requires a fresh supported server preview, including after a failed reload', () => {
  const matchingDraft = { pricingBasis: preview.pricingBasis, effectiveUnitCents: preview.effectiveUnitCents, locationActive: true };
  assert.equal(canConfirmResourceBookingPrice(preview, matchingDraft, false), true);
  assert.equal(canConfirmResourceBookingPrice({ ...preview, confirmationStatus: 'stale' }, matchingDraft, false), true);
  assert.equal(canConfirmResourceBookingPrice({ ...preview, confirmationStatus: 'confirmed' }, matchingDraft, false), false);
  assert.equal(canConfirmResourceBookingPrice({ ...preview, supported: false }, matchingDraft, false), false);
  assert.equal(canConfirmResourceBookingPrice(preview, matchingDraft, true), false);
});

test('preview is read only and confirmation submits only the reviewed basis and revision in its encoded scope', async () => {
  const priorFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, status: 200, json: async () => preview };
  };
  try {
    const scope = ['studio-a', 'branch 2', 'service & care'];
    const result = await getResourceBookingPricePreview('cookie-session', ...scope);
    assert.deepEqual(result, preview);
    await confirmResourceBookingPrice('cookie-session', ...scope, result);
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /tenant\/studio-a\/locations\/branch%202\/services\/service%20%26%20care\/resource-price-confirmation$/);
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(calls[0].options.body, undefined);
    assert.equal(calls[1].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls[1].options.body), { pricingBasis: preview.pricingBasis, expectedRevision: preview.expectedRevision });
  } finally {
    global.fetch = priorFetch;
  }
});

require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  FLAT_SERVICE_PRICE,
  RESOURCE_DURATION_PRICE,
  isVendorServicePricingBasis,
  savedServicePricingBasis,
  servicePriceFieldLabel,
  servicePricingBasisDescription,
} = require('../src/vendor/servicePricingBasis.ts');

test('new and older services stay flat, while an existing resource rate stays selected', () => {
  assert.equal(savedServicePricingBasis(undefined), FLAT_SERVICE_PRICE);
  assert.equal(savedServicePricingBasis(FLAT_SERVICE_PRICE), FLAT_SERVICE_PRICE);
  assert.equal(savedServicePricingBasis(RESOURCE_DURATION_PRICE), RESOURCE_DURATION_PRICE);
});

test('an unknown saved rule cannot silently become flat when the service is edited', () => {
  assert.equal(savedServicePricingBasis('per_hour'), undefined);
  assert.equal(savedServicePricingBasis(null), undefined);
  assert.equal(isVendorServicePricingBasis('per_hour'), false);
  assert.match(servicePricingBasisDescription(undefined), /Choose a rule before saving/);
});

test('unit pricing describes the configured policy duration without claiming a minute interval', () => {
  const label = servicePriceFieldLabel(RESOURCE_DURATION_PRICE, false);
  const description = servicePricingBasisDescription(RESOURCE_DURATION_PRICE);
  assert.equal(label, 'Base price per selected resource per configured duration unit (PHP)');
  assert.match(description, /duration unit comes from that location's queue policy/);
  assert.match(description, /Two resources for one unit each cost twice the rate/);
  assert.doesNotMatch(`${label} ${description}`, /60.minute|30.minute/);
  assert.match(description, /Existing bookings keep their saved amount/);
  assert.equal(servicePriceFieldLabel(FLAT_SERVICE_PRICE, false), 'Service price (PHP)');
  assert.equal(servicePriceFieldLabel(FLAT_SERVICE_PRICE, true), 'Price per unit (PHP)');
});

test('Vendor editor hydrates and submits the saved basis through its shadcn selector', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  assert.match(source, /pricingBasis: service \? savedServicePricingBasis\(service\.pricingBasis\) : FLAT_SERVICE_PRICE/);
  assert.match(source, /bookingSettingsAllowed&&!isVendorServicePricingBasis\(serviceForm\.pricingBasis\)/);
  assert.match(source, /<ConfigurationSelect\s+name="pricingBasis"\s+label="Resource booking price rule"/);
  assert.match(source, /servicePricingBasisDescription\(serviceForm\.pricingBasis\)/);
  assert.match(source, /servicePriceFieldLabel\(serviceForm\.pricingBasis, serviceForm\.allowBookingQuantity === true\)/);
  assert.match(source, /pricingBasis: value/);
  assert.match(source, /vendorDashboardCatalog\.saveService\(token, selectedTenantSlug, editingServiceSlug \|\| null, serviceForm/);
});

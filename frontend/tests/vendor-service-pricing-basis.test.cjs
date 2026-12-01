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
  assert.match(servicePricingBasisDescription(undefined, 60), /Choose a rule before saving/);
});

test('unit pricing names the configured duration and explains the two-court case', () => {
  assert.equal(servicePriceFieldLabel(RESOURCE_DURATION_PRICE, 60, false), 'Base price per selected resource per 60 minutes (PHP)');
  assert.match(servicePricingBasisDescription(RESOURCE_DURATION_PRICE, 60), /Two resources for one block each cost twice the rate/);
  assert.match(servicePricingBasisDescription(RESOURCE_DURATION_PRICE, 60), /Existing bookings keep their saved amount/);
  assert.equal(servicePriceFieldLabel(FLAT_SERVICE_PRICE, 60, false), 'Service price (PHP)');
  assert.equal(servicePriceFieldLabel(FLAT_SERVICE_PRICE, 60, true), 'Price per unit (PHP)');
});

test('Vendor editor hydrates and submits the saved basis through its shadcn selector', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  assert.match(source, /pricingBasis: service \? savedServicePricingBasis\(service\.pricingBasis\) : FLAT_SERVICE_PRICE/);
  assert.match(source, /bookingSettingsAllowed&&!isVendorServicePricingBasis\(serviceForm\.pricingBasis\)/);
  assert.match(source, /<ConfigurationSelect\s+name="pricingBasis"\s+label="Resource booking price rule"/);
  assert.match(source, /pricingBasis: value/);
  assert.match(source, /vendorDashboardCatalog\.saveService\(token, selectedTenantSlug, editingServiceSlug \|\| null, serviceForm/);
});

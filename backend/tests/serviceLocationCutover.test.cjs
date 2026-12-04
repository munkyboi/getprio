const test = require('node:test');
const assert = require('node:assert/strict');
const { loadModuleWithMocks } = require('./helpers/loadModuleWithMocks.cjs');

function fixture() {
  const rows = [{ serviceId: 's', locationId: '1', isActive: true }, { serviceId: 's', locationId: '2', isActive: false }];
  const helper = loadModuleWithMocks(require.resolve('../src/services/serviceLocationCutover'), {
    '../repositories/storeLocations': { findLocationByTenantAndSlug: async (_tenant, slug) => ({ _id: slug.toLowerCase() === 'main' ? '1' : '2' }) },
    '../repositories/locationServices': { listLocationServicesByTenantId: async () => rows },
  });
  return { helper, rows, tenant: { _id: 't' }, service: { _id: 's', isActive: true } };
}

test('old client may save unchanged metadata but cannot overwrite another location status', async () => {
  const { helper, tenant, service } = fixture();
  await helper.checkLegacyStatus({}, tenant, service, { isActive: true, locationServices: [{ locationSlug: 'main', isActive: true }, { locationSlug: 'other', isActive: false }] });
  await assert.rejects(helper.checkLegacyStatus({}, tenant, service, { isActive: false }), { code: 'SERVICE_AVAILABILITY_CONFLICT' });
  await assert.rejects(helper.checkLegacyStatus({}, tenant, service, { locationServices: [{ locationSlug: 'other', isActive: true }] }), { code: 'SERVICE_AVAILABILITY_CONFLICT' });
});

test('managed edit requires current snapshot and rejects stale or duplicate locations', async () => {
  const { helper, rows, tenant, service } = fixture();
  const expected = { isActive: true, locations: [{ locationSlug: 'main', isActive: true }, { locationSlug: 'other', isActive: false }] };
  const body = { locationServices: [{ locationSlug: 'main', isActive: false }, { locationSlug: 'other', isActive: true }] };
  assert.equal(await helper.checkManagedStatus({}, tenant, service, expected, body), false);
  rows[0].isActive = false;
  await assert.rejects(helper.checkManagedStatus({}, tenant, service, expected, body), { code: 'SERVICE_AVAILABILITY_CONFLICT' });
  await assert.rejects(helper.checkManagedStatus({}, tenant, service, { isActive: true, locations: [{ locationSlug: 'main', isActive: false }, { locationSlug: 'MAIN', isActive: false }] }, body), { code: 'SERVICE_AVAILABILITY_CONFLICT' });
});

test('legacy inactive service normalizes only on deliberate location enable', async () => {
  const { helper, tenant, service } = fixture();
  service.isActive = false;
  const expected = { isActive: false, locations: [{ locationSlug: 'main', isActive: true }] };
  assert.equal(await helper.checkManagedStatus({}, tenant, service, expected, { locationServices: [{ locationSlug: 'main', isActive: false }] }), false);
  assert.equal(await helper.checkManagedStatus({}, tenant, service, expected, { locationServices: [{ locationSlug: 'main', isActive: true }] }), true);
});

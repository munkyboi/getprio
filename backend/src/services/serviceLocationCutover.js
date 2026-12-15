const locations = require('../repositories/storeLocations');
const mappings = require('../repositories/locationServices');

function conflict() {
  return Object.assign(new Error('Service availability changed. Reload the service before saving.'), { statusCode: 409, code: 'SERVICE_AVAILABILITY_CONFLICT' });
}

async function readStatuses(client, tenant, service, entries) {
  const saved = (await mappings.listLocationServicesByTenantId(tenant._id, { client })).filter(row => String(row.serviceId) === String(service._id));
  const seen = new Set();
  const result = [];
  for (const entry of entries) {
    if (!entry || typeof entry.locationSlug !== 'string' || !entry.locationSlug.trim()) throw conflict();
    const location = await locations.findLocationByTenantAndSlug(tenant._id, entry.locationSlug.trim(), { client });
    if (!location || seen.has(String(location._id))) throw conflict();
    seen.add(String(location._id));
    const found = saved.find(row => String(row.locationId) === String(location._id));
    result.push({ locationId: String(location._id), isActive: found ? found.isActive : null });
  }
  return result;
}

async function checkLegacyStatus(client, tenant, service, body, { preserveOmitted = false } = {}) {
  if (Object.hasOwn(body, 'isActive') && body.isActive !== service.isActive) throw conflict();
  if (!Array.isArray(body.locationServices)) return;
  const current = await readStatuses(client, tenant, service, body.locationServices);
  for (let i = 0; i < current.length; i++) {
    if (preserveOmitted && !Object.hasOwn(body.locationServices[i], 'isActive') && current[i].isActive !== null) continue;
    const desired = body.locationServices[i].isActive !== false;
    if (desired !== (current[i].isActive === true)) throw conflict();
  }
}

async function checkManagedStatus(client, tenant, service, expected, body) {
  if (!expected || typeof expected.isActive !== 'boolean' || expected.isActive !== service.isActive || !Array.isArray(expected.locations) || !Array.isArray(body.locationServices)) throw conflict();
  const current = await readStatuses(client, tenant, service, expected.locations);
  const desired = await readStatuses(client, tenant, service, body.locationServices);
  if (current.length !== desired.length || current.some((row, i) => row.locationId !== desired[i].locationId || expected.locations[i].isActive !== row.isActive)) throw conflict();
  return !service.isActive && body.locationServices.some(row => row.isActive === true);
}

module.exports = { checkLegacyStatus, checkManagedStatus };

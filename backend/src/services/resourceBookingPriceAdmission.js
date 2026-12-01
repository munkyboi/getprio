const {createHash} = require('node:crypto');
const confirmations = require('../repositories/resourceBookingPriceConfirmations');
const queueTypes = require('./queueTypeService');
const captureV4 = require('./queueSelectionCaptureV4');

const UNCONFIRMED = 'BOOKING_RESOURCE_PRICE_UNCONFIRMED';
const ALL_OPERATIONAL_RESOURCE = 'all_operational_resource';
function fail(code, message) {
  throw Object.assign(new Error(message), {code, statusCode: 409});
}

function parseScopes(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return null;
  const entries = value.split(',');
  if (entries.length > 64) return null;
  const scopes = new Set();
  for (const entry of entries) {
    const match = /^([1-9]\d{0,18}):([1-9]\d{0,18})$/u.exec(entry);
    if (!match || BigInt(match[1]) > 9223372036854775807n || BigInt(match[2]) > 9223372036854775807n || scopes.has(entry)) return null;
    scopes.add(entry);
  }
  return scopes;
}

function canonicalId(value) {
  const id = String(value ?? '');
  return /^[1-9]\d{0,18}$/u.test(id) && BigInt(id) <= 9223372036854775807n;
}

function enforcedFor(scope, source = process.env) {
  if (source.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED !== '1') return false;
  const configured = source.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES;
  if (configured === ALL_OPERATIONAL_RESOURCE) {
    if (!canonicalId(scope?.tenantId) || !canonicalId(scope?.locationId)) return false;
  } else if (!parseScopes(configured)?.has(`${scope?.tenantId}:${scope?.locationId}`)) return false;
  return require('./bookingSelectionServiceV4').scopeAllowed(scope, source);
}

function couldApplyToTenant(tenantId, source = process.env) {
  if (source.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED !== '1' || source.BOOKING_SELECTION_V4_ENABLED !== '1') return false;
  const configured = source.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES;
  if (configured === ALL_OPERATIONAL_RESOURCE) return canonicalId(tenantId);
  const scopes = parseScopes(configured);
  return Boolean(scopes && [...scopes].some(entry => entry.startsWith(`${tenantId}:`)));
}

// Catalog writers acquire this branch lock before changing prices or confirmations.
// Hold the same lock through the OTP price check and insert so a code is never
// issued from a confirmation that a concurrent catalog write just invalidated.
async function lockScope(client, scope) {
  if (!enforcedFor(scope)) return;
  const result = await client.query(`SELECT id FROM store_locations
    WHERE tenant_id=$1 AND id=$2 AND is_active FOR NO KEY UPDATE`, [scope.tenantId, scope.locationId]);
  if (result.rows.length !== 1) fail('BOOKING_NOT_FOUND', 'Booking location not found.');
}

function durationVersion(service) {
  return createHash('sha256').update(JSON.stringify([service.id, service.durationPolicy])).digest('hex');
}

async function statuses(client, scope, raw) {
  if (!enforcedFor(scope)) return null;
  const rows = await confirmations.readResourceOfferings(client, scope);
  const policies = new Map(raw.services.map(service => [String(service.id), service]));
  return new Map(rows.map(row => {
    const policy = policies.get(String(row.service_id));
    const cents = Number(row.effective_unit_cents);
    const confirmed = Boolean(policy?.durationPolicy && Number.isSafeInteger(cents) && cents >= 0 &&
      row.confirmed_basis === row.pricing_basis && Number(row.confirmed_unit_cents) === cents &&
      row.confirmed_currency === row.currency && row.confirmed_duration_version === durationVersion(policy));
    return [String(row.service_id), {...row, confirmed}];
  }));
}

function assertSelected(statusMap, selections) {
  if (!statusMap) return;
  for (const root of selections) {
    const ids = [root.serviceId, ...root.resources.flatMap(resource => resource.extras.map(extra => extra.serviceId))];
    if (ids.some(id => statusMap.get(String(id))?.confirmed !== true))
      fail(UNCONFIRMED, 'Booking for this service is temporarily unavailable. Please contact the vendor.');
  }
}

function catalogOfferings(raw, serviceIds, statusMap) {
  const candidates = raw.services.filter(service => serviceIds.has(String(service.id)));
  if (!statusMap) return {services: candidates, blockedServices: []};
  const services = [], blockedServices = [];
  for (const service of candidates) {
    const eligibleExtras = service.extras.filter(extra => statusMap.get(String(extra.serviceId))?.confirmed === true);
    if (statusMap.get(String(service.id))?.confirmed !== true ||
      service.extras.some(extra => extra.selectionRequirement === 'required' && !eligibleExtras.includes(extra))) {
      blockedServices.push({id: service.id, name: service.name, reasonCode: UNCONFIRMED});
    } else {
      services.push({...service, extras: eligibleExtras});
    }
  }
  return {services, blockedServices};
}

async function assertLegacyAllowed(client, scope, serviceSlugs) {
  if (!enforcedFor(scope)) return;
  const queue = await queueTypes.execution(client, scope, {lock: false});
  if (queue.type !== 'resource' || queue.capabilities?.resource !== true ||
    queue.policy?.lifecycle?.state !== 'active' || queue.policy?.features?.booking?.enabled !== true) return;
  const raw = await captureV4.readCatalog(client, scope);
  if (raw.workflow?.mode !== 'linear') return;
  const byId = await statuses(client, scope, raw);
  const bySlug = new Map([...byId.values()].map(row => [row.slug, row]));
  const resourceServices = serviceSlugs.map(slug => bySlug.get(slug)).filter(Boolean);
  if (!resourceServices.length) return;
  if (resourceServices.some(service => !service.confirmed))
    fail(UNCONFIRMED, 'Booking for this service is temporarily unavailable. Please contact the vendor.');
  fail('BOOKING_RESOURCE_SELECTION_REQUIRED', 'Choose staff, space, or equipment in the service booking form.');
}

module.exports = {UNCONFIRMED, parseScopes, enforcedFor, couldApplyToTenant, lockScope, statuses, assertSelected, catalogOfferings, assertLegacyAllowed};

const {createHash} = require('node:crypto');
const db = require('../config/db');
const captureV4 = require('./queueSelectionCaptureV4');
const {withTenantCatalogTransaction, advanceBranchRevisions} = require('../repositories/resourceLedger');
const {readAuthorizedVendorQueueActor} = require('./vendorQueueTransactionService');
const confirmations = require('../repositories/resourceBookingPriceConfirmations');

function fail(code, message, statusCode = 409) {
  throw Object.assign(new Error(message), {code, statusCode});
}

function durationVersion(service) {
  return createHash('sha256').update(JSON.stringify([service.id, service.durationPolicy])).digest('hex');
}

function revision(offering, catalogRevision, policyVersion) {
  return createHash('sha256').update(JSON.stringify({
    locationServiceId: offering.location_service_id,
    serviceId: offering.service_id,
    catalogRevision,
    pricingBasis: offering.pricing_basis,
    effectiveUnitCents: offering.effective_unit_cents,
    currency: offering.currency,
    serviceActive: offering.service_active,
    offeringActive: offering.offering_active,
    locationActive: offering.location_active,
    durationVersion: policyVersion
  })).digest('hex');
}

function matches(confirmation, preview) {
  return Boolean(confirmation &&
    confirmation.pricing_basis === preview.pricingBasis &&
    Number(confirmation.effective_unit_cents) === preview.effectiveUnitCents &&
    confirmation.currency === preview.currency &&
    confirmation.duration_version === preview.durationVersion);
}

async function readPreview(client, {tenantId, locationSlug, serviceSlug}, {lock = false} = {}) {
  const offering = await confirmations.readOffering(client, {tenantId, locationSlug, serviceSlug}, {lock});
  if (!offering) fail('RESOURCE_PRICE_OFFERING_NOT_FOUND', 'Service offering not found.', 404);
  const scope = {tenantId: String(tenantId), locationId: offering.location_id};
  const raw = await captureV4.readCatalog(client, scope);
  const service = raw.services.find(item => String(item.id) === offering.service_id);
  const unitCents = Number(offering.effective_unit_cents);
  const supported = Boolean(offering.resource_configured && service?.durationPolicy &&
    raw.workflow?.mode === 'linear' && offering.service_active && offering.offering_active && offering.location_active &&
    Number.isSafeInteger(unitCents) && unitCents >= 0 && typeof offering.currency === 'string' && offering.currency.length > 0);
  const policyVersion = service?.durationPolicy ? durationVersion(service) : null;
  const confirmation = await confirmations.readConfirmation(client, offering.location_service_id, {lock});
  const preview = {
    locationServiceId: offering.location_service_id,
    serviceId: offering.service_id,
    serviceName: offering.service_name,
    locationSlug,
    serviceSlug,
    pricingBasis: offering.pricing_basis,
    effectiveUnitCents: unitCents,
    currency: offering.currency,
    durationMinutes: service?.durationPolicy?.baseMinutes ?? null,
    durationVersion: policyVersion,
    expectedRevision: revision(offering, raw.catalogRevision, policyVersion),
    supported,
    reasonCode: supported ? null : 'RESOURCE_PRICING_POLICY_UNSUPPORTED'
  };
  return {offering, confirmation, preview: {
    ...preview,
    confirmationStatus: matches(confirmation, preview) ? 'confirmed' : confirmation ? 'stale' : 'unconfirmed',
    confirmedAt: confirmation?.confirmed_at ?? null,
    confirmedByUserId: confirmation?.confirmed_by_user_id ?? null
  }};
}

async function getPreview({tenantId, locationSlug, serviceSlug}) {
  const {preview} = await readPreview(db.pool, {tenantId, locationSlug, serviceSlug});
  return preview;
}

async function confirm({tenantId, locationSlug, serviceSlug, actorUserId, body}) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
    Object.keys(body).some(key => !['pricingBasis', 'expectedRevision'].includes(key)) ||
    !['flat_per_booking', 'per_selected_resource_duration_unit'].includes(body.pricingBasis) ||
    typeof body.expectedRevision !== 'string' || !/^[0-9a-f]{64}$/u.test(body.expectedRevision)) {
    fail('RESOURCE_PRICE_CONFIRMATION_INVALID', 'Review the pricing choice and reload its preview.', 400);
  }
  return withTenantCatalogTransaction({
    pool: db.pool, tenantId: String(tenantId), actorUserId: String(actorUserId),
    authorize: async (client, scope) => Boolean(await readAuthorizedVendorQueueActor(client, scope, 'tenant.service.manage', {forShare: true}))
  }, async (client) => {
    const {offering, confirmation, preview} = await readPreview(client, {tenantId, locationSlug, serviceSlug}, {lock: true});
    if (!preview.supported) fail('RESOURCE_PRICING_POLICY_UNSUPPORTED', 'Finish the resource booking setup before confirming its price.');
    if (body.pricingBasis !== preview.pricingBasis) fail('RESOURCE_PRICE_BASIS_MISMATCH', 'The selected price rule differs from the saved service rule. Reload and review it.');
    if (body.expectedRevision !== preview.expectedRevision &&
      !(preview.confirmationStatus === 'confirmed' && confirmation?.preview_revision === body.expectedRevision))
      fail('RESOURCE_PRICE_PREVIEW_STALE', 'The service price or duration changed. Reload and review it.');
    if (preview.confirmationStatus === 'confirmed') return preview;
    await confirmations.saveConfirmation(client, offering, preview, actorUserId);
    await advanceBranchRevisions(client, String(tenantId), [offering.location_id]);
    return (await readPreview(client, {tenantId, locationSlug, serviceSlug})).preview;
  });
}

module.exports = {getPreview, confirm, readPreview, durationVersion, revision, matches};

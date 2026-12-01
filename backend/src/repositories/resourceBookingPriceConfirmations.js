const db = require('../config/db');

async function readOffering(client, {tenantId, locationSlug, serviceSlug}, {lock = false} = {}) {
  const result = await (client || db.pool).query(`
    SELECT l.id::text AS location_service_id, l.tenant_id::text AS tenant_id,
      l.location_id::text AS location_id,
      s.id::text AS service_id, s.name AS service_name, s.pricing_basis,
      COALESCE(l.price_amount_cents, s.price_amount_cents) AS effective_unit_cents,
      s.currency, s.is_active AS service_active, l.is_active AS offering_active,
      loc.is_active AS location_active,
      EXISTS (SELECT 1 FROM service_resource_requirements r
        WHERE r.tenant_id=s.tenant_id AND r.location_id=l.location_id AND r.service_id=s.id) AS resource_configured
    FROM vendor_services s
    JOIN location_services l ON (l.service_id,l.tenant_id)=(s.id,s.tenant_id)
    JOIN store_locations loc ON (loc.id,loc.tenant_id)=(l.location_id,l.tenant_id)
    WHERE s.tenant_id=$1 AND loc.slug=$2 AND s.slug=$3
    ${lock ? 'FOR UPDATE OF s,l' : ''}
  `, [tenantId, locationSlug, serviceSlug]);
  return result.rows[0] || null;
}

async function readConfirmation(client, locationServiceId, {lock = false} = {}) {
  const result = await (client || db.pool).query(`
    SELECT pricing_basis,effective_unit_cents,currency,duration_version,preview_revision,
      confirmed_by_user_id::text,confirmed_at,revision::text
    FROM resource_booking_price_confirmations
    WHERE location_service_id=$1 ${lock ? 'FOR UPDATE' : ''}
  `, [locationServiceId]);
  return result.rows[0] || null;
}

async function saveConfirmation(client, offering, selected, actorUserId) {
  const values = [offering.location_service_id, selected.pricingBasis,
    selected.effectiveUnitCents, selected.currency, selected.durationVersion,
    selected.expectedRevision, actorUserId];
  const result = await client.query(`
    INSERT INTO resource_booking_price_confirmations
      (location_service_id,pricing_basis,effective_unit_cents,currency,duration_version,preview_revision,confirmed_by_user_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (location_service_id) DO UPDATE SET
      pricing_basis=EXCLUDED.pricing_basis,
      effective_unit_cents=EXCLUDED.effective_unit_cents,
      currency=EXCLUDED.currency,
      duration_version=EXCLUDED.duration_version,
      preview_revision=EXCLUDED.preview_revision,
      confirmed_by_user_id=EXCLUDED.confirmed_by_user_id,
      confirmed_at=NOW(),
      revision=resource_booking_price_confirmations.revision+1
    RETURNING revision::text,confirmed_at,confirmed_by_user_id::text
  `, values);
  await client.query(`
    INSERT INTO resource_booking_price_confirmation_events
      (location_service_id,tenant_id,location_id,service_id,pricing_basis,effective_unit_cents,currency,duration_version,actor_user_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
  `, [offering.location_service_id, offering.tenant_id, offering.location_id,
    offering.service_id, selected.pricingBasis, selected.effectiveUnitCents,
    selected.currency, selected.durationVersion, actorUserId]);
  return result.rows[0];
}

module.exports = {readOffering, readConfirmation, saveConfirmation};

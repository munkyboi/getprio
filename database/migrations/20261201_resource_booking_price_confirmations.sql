BEGIN;

-- A Vendor must explicitly confirm the effective price rule for each offered location.
-- Existing mappings are deliberately left without a confirmation.
CREATE TABLE IF NOT EXISTS resource_booking_price_confirmations (
  location_service_id BIGINT PRIMARY KEY REFERENCES location_services(id) ON DELETE CASCADE,
  pricing_basis TEXT NOT NULL CHECK (pricing_basis IN ('flat_per_booking', 'per_selected_resource_duration_unit')),
  effective_unit_cents INTEGER NOT NULL CHECK (effective_unit_cents >= 0),
  currency TEXT NOT NULL CHECK (currency <> ''),
  duration_version CHAR(64) NOT NULL CHECK (duration_version ~ '^[0-9a-f]{64}$'),
  preview_revision CHAR(64) NOT NULL CHECK (preview_revision ~ '^[0-9a-f]{64}$'),
  confirmed_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0)
);

CREATE TABLE IF NOT EXISTS resource_booking_price_confirmation_events (
  id BIGSERIAL PRIMARY KEY,
  location_service_id BIGINT REFERENCES location_services(id) ON DELETE SET NULL,
  tenant_id BIGINT NOT NULL,
  location_id BIGINT NOT NULL,
  service_id BIGINT NOT NULL,
  pricing_basis TEXT NOT NULL CHECK (pricing_basis IN ('flat_per_booking', 'per_selected_resource_duration_unit')),
  effective_unit_cents INTEGER NOT NULL CHECK (effective_unit_cents >= 0),
  currency TEXT NOT NULL CHECK (currency <> ''),
  duration_version CHAR(64) NOT NULL CHECK (duration_version ~ '^[0-9a-f]{64}$'),
  actor_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS resource_booking_price_confirmation_events_scope_idx
  ON resource_booking_price_confirmation_events (tenant_id, location_id, service_id, created_at DESC);

COMMIT;

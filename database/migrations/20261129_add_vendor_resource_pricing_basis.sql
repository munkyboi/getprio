BEGIN;

ALTER TABLE vendor_services
  ADD COLUMN IF NOT EXISTS pricing_basis TEXT NOT NULL DEFAULT 'flat_per_booking'
  CHECK (pricing_basis IN ('flat_per_booking', 'per_selected_resource_duration_unit'));

COMMIT;

BEGIN;
-- Fail quickly instead of queuing an exclusive table lock behind live traffic.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '120s';

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

-- The old partial unique index admits only one protected row per member. Keep it
-- until the interval constraint exists so concurrent reservations never have an
-- unprotected window. The DO guard also permits replay if the migration marker
-- could not be written after this SQL transaction committed.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'resource_ledger_reservations'::regclass
      AND conname = 'resource_reservation_named_member_interval_excl'
  ) THEN
    EXECUTE $ddl$
      ALTER TABLE resource_ledger_reservations
        ADD CONSTRAINT resource_reservation_named_member_interval_excl
        EXCLUDE USING gist (
          resource_member_id WITH =,
          tstzrange(starts_at, ends_at, '[)') WITH &&
        ) WHERE (resource_member_id IS NOT NULL AND state = 'protected')
    $ddl$;
  END IF;
END;
$$;

DROP INDEX IF EXISTS resource_reservation_named_member_idx;
-- resource_allocation_named_member_active_idx deliberately remains unchanged.
COMMIT;

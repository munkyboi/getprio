-- Sandbox-only schema. This file is not part of the automatic migration set.
-- Apply only after independently verifying the connected database is isolated
-- from production. This flag is an additional accident guard, not identity proof.
BEGIN;
DO $$
BEGIN
  IF current_setting('getprio.sandbox_identity_projection', true) IS DISTINCT FROM 'enabled' THEN
    RAISE EXCEPTION 'Sandbox identity projection is not enabled for this session';
  END IF;
END $$;
CREATE TABLE sandbox_authorization_projection (
  key_id UUID PRIMARY KEY,
  project_id UUID NOT NULL,
  actor_user_id BIGINT NOT NULL CHECK (actor_user_id > 0),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX sandbox_authorization_projection_project_idx
  ON sandbox_authorization_projection (project_id);
COMMIT;

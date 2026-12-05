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
CREATE TABLE sandbox_project_identity (
  project_id UUID PRIMARY KEY
);
-- This is a separate identity namespace, not a row in users and not a login.
CREATE TABLE sandbox_actor_identity (
  actor_user_id BIGINT PRIMARY KEY CHECK (actor_user_id > 0)
);
CREATE TABLE sandbox_authorization_projection (
  key_id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES sandbox_project_identity(project_id) ON DELETE RESTRICT,
  actor_user_id BIGINT NOT NULL REFERENCES sandbox_actor_identity(actor_user_id) ON DELETE RESTRICT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (key_id, project_id)
);
CREATE INDEX sandbox_authorization_projection_project_idx
  ON sandbox_authorization_projection (project_id);
COMMIT;

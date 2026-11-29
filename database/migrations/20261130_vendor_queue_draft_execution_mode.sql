BEGIN;

ALTER TABLE queue_plan_drafts
  ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'parallel'
  CHECK (execution_mode IN ('parallel', 'sequential'));

COMMIT;

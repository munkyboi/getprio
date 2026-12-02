BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '120s';

CREATE TABLE IF NOT EXISTS platform_api_rate_limit_policy (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
  -- Local-only previews can use 10,000-20,000. Production validation still
  -- caps writes at 5,000 and treats out-of-profile rows as baseline.
  override_limit INTEGER CHECK (override_limit BETWEEN 1000 AND 20000),
  expires_at TIMESTAMPTZ,
  change_reason TEXT,
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT platform_api_rate_limit_override_pair CHECK (
    (override_limit IS NULL AND expires_at IS NULL) OR
    (override_limit IS NOT NULL AND expires_at IS NOT NULL)
  )
);

INSERT INTO platform_api_rate_limit_policy (singleton)
VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;
COMMIT;

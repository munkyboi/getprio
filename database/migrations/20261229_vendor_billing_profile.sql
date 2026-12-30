CREATE TABLE IF NOT EXISTS tenant_billing_profiles (
  tenant_id BIGINT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

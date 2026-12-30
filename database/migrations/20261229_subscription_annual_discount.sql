ALTER TABLE subscription_plans
  ADD COLUMN IF NOT EXISTS annual_discount_basis_points INTEGER;

ALTER TABLE subscription_plans
  DROP CONSTRAINT IF EXISTS subscription_plans_annual_discount_check,
  ADD CONSTRAINT subscription_plans_annual_discount_check CHECK (
    annual_discount_basis_points IS NULL OR (
      slug IN ('economical', 'pro')
      AND annual_discount_basis_points BETWEEN 0 AND 9999
      AND ROUND(monthly_amount_cents::numeric * 12 * (10000 - annual_discount_basis_points) / 10000) >= 100
    )
  );

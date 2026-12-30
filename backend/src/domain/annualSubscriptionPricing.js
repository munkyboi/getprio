const DISCOUNTABLE_PLANS = new Set(["economical", "pro"]);
const BASIS_POINTS = 10_000;
const MIN_CHECKOUT_AMOUNT_CENTS = 100;

function annualAmountCents(monthlyAmountCents, standardAnnualAmountCents, discountBasisPoints) {
  if (discountBasisPoints == null) return standardAnnualAmountCents;
  return Math.round(monthlyAmountCents * 12 * (BASIS_POINTS - discountBasisPoints) / BASIS_POINTS);
}

function mapAnnualPricing(row) {
  if (!row || !DISCOUNTABLE_PLANS.has(row.slug)) return null;
  const discountBasisPoints = row.annual_discount_basis_points ?? null;
  return {
    planSlug: row.slug,
    checkoutEnabled: row.checkout_enabled,
    currency: row.currency,
    monthlyAmountCents: row.monthly_amount_cents,
    standardAnnualAmountCents: row.annual_amount_cents,
    annualAmountCents: annualAmountCents(row.monthly_amount_cents, row.annual_amount_cents, discountBasisPoints),
    discountBasisPoints,
    policyRevision: Number(row.policy_revision || 1)
  };
}

function previewAnnualDiscount(row, { discountBasisPoints, expectedPolicyRevision } = {}) {
  const before = mapAnnualPricing(row);
  if (!before?.checkoutEnabled || before.monthlyAmountCents <= 0 || before.standardAnnualAmountCents <= 0) {
    throw Object.assign(new Error("Annual discounts are available only for paid plans with self-serve checkout."), {
      statusCode: 400, code: "ANNUAL_DISCOUNT_PLAN_INELIGIBLE"
    });
  }
  if (!Number.isInteger(expectedPolicyRevision) || expectedPolicyRevision !== before.policyRevision) {
    throw Object.assign(new Error("The plan changed. Reload its pricing and review the discount again."), {
      statusCode: 409, code: "TRANSACTION_PREVIEW_STALE"
    });
  }
  if (discountBasisPoints !== null && (
    !Number.isInteger(discountBasisPoints) || discountBasisPoints < 0 || discountBasisPoints >= BASIS_POINTS
  )) {
    throw Object.assign(new Error("Enter a discount from 0% to 99.99%, with up to two decimal places."), {
      statusCode: 400, code: "ANNUAL_DISCOUNT_INVALID"
    });
  }
  const amount = annualAmountCents(before.monthlyAmountCents, before.standardAnnualAmountCents, discountBasisPoints);
  if (amount < MIN_CHECKOUT_AMOUNT_CENTS) {
    throw Object.assign(new Error("The annual amount must be at least PHP 1.00."), {
      statusCode: 400, code: "ANNUAL_AMOUNT_BELOW_MINIMUM"
    });
  }
  return { before, after: { ...before, discountBasisPoints, annualAmountCents: amount } };
}

module.exports = { mapAnnualPricing, previewAnnualDiscount };

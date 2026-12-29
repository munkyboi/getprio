const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { assertPermission, getGlobalPermissions } = require("../src/services/permissions");
const { mapAnnualPricing, previewAnnualDiscount } = require("../src/domain/annualSubscriptionPricing");
const { validatePlanMutation } = require("../src/services/planPolicyService");

const planRow = {
  slug: "economical", checkout_enabled: true, currency: "PHP",
  monthly_amount_cents: 49_900, annual_amount_cents: 498_000, policy_revision: 3
};

test("annual discount uses 12 monthly payments with centavo rounding; reset preserves the standard price", () => {
  assert.equal(mapAnnualPricing(planRow).annualAmountCents, 498_000);
  assert.equal(previewAnnualDiscount(planRow, { discountBasisPoints: 0, expectedPolicyRevision: 3 }).after.annualAmountCents, 598_800);
  assert.equal(previewAnnualDiscount(planRow, { discountBasisPoints: 1_234, expectedPolicyRevision: 3 }).after.annualAmountCents, 524_908);
  assert.equal(previewAnnualDiscount({ ...planRow, annual_discount_basis_points: 2_500 },
    { discountBasisPoints: null, expectedPolicyRevision: 3 }).after.annualAmountCents, 498_000);
  assert.throws(() => validatePlanMutation({ slug: "economical", price: { monthlyAmountCents: 49_900, annualAmountCents: 524_908 } }),
    { code: "PAID_PRICE_INVARIANT" });
});

test("annual discount rejects unauthorized price shapes and stale revisions", () => {
  for (const discountBasisPoints of [undefined, "1000", 1000.1, -1, 10_000, Infinity]) {
    assert.throws(() => previewAnnualDiscount(planRow, { discountBasisPoints, expectedPolicyRevision: 3 }),
      { code: "ANNUAL_DISCOUNT_INVALID" });
  }
  assert.throws(() => previewAnnualDiscount(planRow, { discountBasisPoints: 9_999, expectedPolicyRevision: 3 }),
    { code: "ANNUAL_AMOUNT_BELOW_MINIMUM" });
  assert.throws(() => previewAnnualDiscount(planRow, { discountBasisPoints: 1_000, expectedPolicyRevision: 2 }),
    { code: "TRANSACTION_PREVIEW_STALE" });
  for (const row of [{ ...planRow, slug: "free" }, { ...planRow, slug: "enterprise" }, { ...planRow, checkout_enabled: false }, null]) {
    assert.throws(() => previewAnnualDiscount(row, { discountBasisPoints: 1_000, expectedPolicyRevision: 3 }),
      { code: "ANNUAL_DISCOUNT_PLAN_INELIGIBLE" });
  }
});

test("Platform pricing preview and publish enforce the plan permission, rollout control, confirmation, and audit", async () => {
  const routes = [];
  const calls = [];
  const fakeRouter = new Proxy({}, { get: (_, method) => (...args) => routes.push([method, ...args]) });
  const requirePlatformPermission = (permission) => async (request, _response, next) => {
    assertPermission(request.user, permission);
    return next();
  };
  const mocks = {
    express: { Router: () => fakeRouter },
    "../middleware/asyncHandler": (handler) => handler,
    "../middleware/auth": { requirePlatformPermission },
    "../middleware/releaseControl": {
      assertReleaseControl: (name) => calls.push(["releaseControl", name]),
      requireReleaseControl: (name) => ({ name })
    },
    "../middleware/idempotency": { requireIdempotency: (action) => ({ action }) },
    "../services/permissions": { getGlobalPermissions },
    "../config/db": { withTransaction: async (handler) => handler("private-client") },
    "../services/privilegedPreviewService": {
      resolvePreview: async (request, options) => {
        calls.push(["preview", request, options]);
        return { payload: request.payload, revision: "server-preview", annualPricing: previewAnnualDiscount(planRow, request.payload) };
      }
    },
    "../services/privilegedTransactionService": {
      issueConfirmation: async (request) => { calls.push(["issue", request]); return { token: "test-token" }; },
      consumeConfirmation: async (request, options) => {
        calls.push(["confirmation", request, options]);
        if (request.token !== "test-token") throw Object.assign(new Error("Invalid confirmation"), { statusCode: 403 });
      }
    },
    "../repositories/subscriptionPlans": {
      publishAnnualDiscount: async (_slug, change, _user, options) => {
        calls.push(["publish", change, options]);
        return { ...previewAnnualDiscount(planRow, change).after, policyRevision: 4 };
      }
    },
    "../services/securityAuditService": { record: async (data, options) => calls.push(["audit", data, options]) }
  };
  const fallback = new Proxy({}, { get: () => () => undefined });
  vm.runInNewContext(readFileSync(require.resolve("../src/routes/platformRoutes"), "utf8"), {
    require: (name) => mocks[name] || fallback, module: { exports: {} }, process: { env: {} }
  });

  const action = "plan.annual_discount.publish";
  const preview = routes.find(([method, path]) => method === "post" && path === "/privileged-actions/preview").at(-1);
  const publishRoute = routes.find(([method, path]) => method === "patch" && path === "/plans/:planSlug/annual-discount");
  assert.equal(publishRoute[3].name, "planPolicyMutations");
  assert.equal(publishRoute[4].action, "platform.plan.annual_discount.publish");
  const [, , publishPermission, , , publish] = publishRoute;
  const payload = { discountBasisPoints: 1_234, expectedPolicyRevision: 3 };
  const reason = "Test annual price change";
  const requestFor = (role) => ({
    body: { action, target: "economical", reason, payload, ...payload, previewRevision: "server-preview" },
    params: { planSlug: "economical" }, auth: { session: { _id: "test-session" } },
    user: { _id: "9", roles: [role] }, get: () => "test-token",
  });
  let result;
  let status;
  const response = {
    status: (code) => { status = code; return response; },
    json: (body) => { result = body; }
  };
  for (const role of ["vendor_admin", "platform_release_observer"]) {
    const request = requestFor(role);
    await assert.rejects(preview(request, response), { statusCode: 403 });
    await assert.rejects(publishPermission(request, response, () => publish(request, response)), { statusCode: 403 });
  }
  assert.deepEqual(calls.map(([name]) => name), ["releaseControl", "releaseControl"]);
  const admin = requestFor("platform_admin");
  await publish({ ...admin, body: undefined }, response);
  assert.equal(status, 400);
  assert.deepEqual(calls.map(([name]) => name), ["releaseControl", "releaseControl"]);
  await preview(admin, response);
  assert.equal(result.preview.annualPricing.after.annualAmountCents, 524_908);
  assert.equal(result.confirmation.token, "test-token");
  await assert.rejects(publish({ ...admin, get: () => undefined }, response), { statusCode: 403 });
  assert.equal(calls.some(([name]) => name === "publish" || name === "audit"), false);

  await publishPermission(admin, response, () => publish(admin, response));
  assert.equal(result.annualPricing.policyRevision, 4);
  assert.equal(calls.at(-4)[2].lock, true);
  assert.equal(calls.at(-3)[1].previewRevision, "server-preview");
  assert.equal(calls.at(-3)[2].client, "private-client");
  assert.equal(calls.at(-1)[1].resourceId, "economical");
  assert.equal(calls.at(-1)[1].beforeState.annualAmountCents, 498_000);
  assert.equal(calls.at(-1)[1].afterState.annualAmountCents, 524_908);
  assert.equal(calls.at(-1)[2].client, "private-client");
});

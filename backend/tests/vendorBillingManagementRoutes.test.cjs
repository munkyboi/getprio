const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

test("Vendor Billing validates filters and profile writes behind tenant billing permissions", async () => {
  const calls = [];
  const routes = new Map();
  const register = method => (path, ...handlers) => routes.set(`${method} ${path}`, handlers);
  const authenticate = () => {};
  const mocks = {
    express: { Router: () => ({ get: register("GET"), post: register("POST"), put: register("PUT"), use() {} }) },
    "express-rate-limit": { rateLimit: () => () => {}, ipKeyGenerator: () => "" },
    "../middleware/asyncHandler": handler => handler,
    "../middleware/auth": {
      authenticate,
      userHasTenantAccess: (user, tenantId) => user.tenantId === tenantId,
      assertTenantPermission: (user, _tenantId, permission) => {
        if (!user.permissions.includes(permission)) throw Object.assign(new Error("Denied"), { statusCode: 403 });
      }
    },
    "../repositories/tenants": { findTenantBySlug: async slug => slug === "other" ? { _id: "other" } : { _id: "tenant" } },
    "../repositories/billing": {
      listSubscriptionTransactions: async (id, filters) => { calls.push([id, filters]); return { items: [] }; },
      getBillingProfile: async id => { calls.push(id); return {}; },
      saveBillingProfile: async (id, profile) => { calls.push([id, profile]); return profile; }
    },
    "../middleware/idempotency": { requireIdempotency() {} },
    "../middleware/releaseControl": { requireReleaseControl() {} }
  };
  const routeSource = readFileSync(require.resolve("../src/routes/billingRoutes.js"), "utf8");
  vm.runInNewContext(routeSource, { require: name => mocks[name] || {}, module: { exports: {} } });
  const tenant = "/tenant/:tenantSlug";
  const reader = { tenantId: "tenant", permissions: ["tenant.billing.read"] };
  const manager = { ...reader, permissions: [...reader.permissions, "tenant.billing.manage"] };
  const invoke = async (route, { user, tenantSlug = "demo", query = {}, body } = {}) => {
    const [session, authorize, handler] = routes.get(route);
    assert.equal(session, authenticate);
    const req = { user, params: { tenantSlug }, query, body };
    let admitted = false;
    await authorize(req, null, () => { admitted = true; });
    assert.ok(admitted);
    let response;
    const res = { set(key, value) { assert.equal(key, "Cache-Control"); assert.equal(value, "no-store"); return this; }, json(value) { response = value; } };
    await handler(req, res);
    return response;
  };
  await assert.rejects(invoke(`GET ${tenant}/transactions`, { user: reader, tenantSlug: "other" }), { statusCode: 403 });
  await assert.rejects(invoke(`GET ${tenant}/profile`, { user: { ...reader, permissions: [] } }), { statusCode: 403 });
  await assert.rejects(invoke(`PUT ${tenant}/profile`, { user: reader, body: { name: "Demo" } }), { statusCode: 403 });
  for (const query of [{ page: "-1" }, { page: ["1"] }, { status: "invented" }]) {
    await assert.rejects(invoke(`GET ${tenant}/transactions`, { user: reader, query }), { statusCode: 400 });
  }
  for (const body of [{ name: "Line\nBreak" }, { paymentMethodId: "private" }, { email: "missing-domain" }, { country: "PHL" }]) {
    await assert.rejects(invoke(`PUT ${tenant}/profile`, { user: manager, body }), { statusCode: 400 });
  }
  assert.equal(calls.length, 0);
  await invoke(`GET ${tenant}/transactions`, { user: reader, query: { page: "2", status: "paid" } });
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), ["tenant", { page: 2, status: "paid" }]);
  const response = await invoke(`PUT ${tenant}/profile`, { user: manager, body: { name: " Demo ", line2: "  ", country: "ph" } });
  assert.deepEqual(JSON.parse(JSON.stringify(response.profile)), { name: "Demo", country: "PH" });
});

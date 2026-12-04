const test = require("node:test");
const assert = require("node:assert/strict");
const { loadModuleWithMocks } = require("./helpers/loadModuleWithMocks.cjs");

function fixture({ globalActive = true, authorized = true, allowed = true } = {}) {
  const calls = [];
  const state = new Map([["10", { isActive: true, capacity: 7, priceAmountCents: 4200 }], ["11", { isActive: true, capacity: 4 }]]);
  const client = {};
  const service = loadModuleWithMocks(require.resolve("../src/services/locationServiceStatusService"), {
    "./serviceDeactivationService": { withCatalogService: async (tenant, slug, actor, callback) => {
      assert.equal(tenant._id, "1"); assert.equal(slug, "cut"); assert.equal(actor, "actor");
      if (!authorized) throw Object.assign(Error("Denied"), { statusCode: 403 });
      return callback(client, ["10", "11", "12"], { _id: "2", isActive: globalActive });
    } },
    "./entitlementAdmissionService": { admit: async args => { calls.push(["admit", args.featureKey]); if (!allowed) throw Object.assign(Error("Not included"), { statusCode: 403 }); } },
    "./entitlementResolver": { resolveTenantPolicy: async () => ({}), assertFeature: () => calls.push(["queue-policy"]) },
    "../repositories/vendorServices": { updateService: async (id, changes) => { calls.push(["global", id, changes]); return { _id: id, ...changes }; } },
    "../repositories/storeLocations": { findLocationByTenantAndSlug: async (_tenant, slug) => ({ main: { _id: "10", isActive: true }, other: { _id: "11", isActive: true }, missing: { _id: "12", isActive: true }, inactive: { _id: "13", isActive: false } })[slug] || null },
    "../repositories/locationServices": {
      disableServiceMappings: async () => { calls.push(["normalize"]); for (const value of state.values()) value.isActive = false; },
      findLocationServiceByLocationAndServiceId: async (_tenant, id) => state.get(id) || null,
      setLocationServiceActive: async data => { calls.push(["mapping", data.locationId, data.isActive]); const value = { ...(state.get(data.locationId) || {}), isActive: data.isActive }; state.set(data.locationId, value); return value; }
    },
    "../repositories/resourceLedger": { advanceBranchRevisions: async (_client, tenant, ids) => calls.push(["revisions", tenant, ids]) }
  });
  return { service, calls, state };
}
const opts = { actorUserId: "actor", catalogMode: "booking" };
const tenant = { _id: "1" };
test("changing one location leaves other availability and configuration intact", async () => {
  const f = fixture();
  await f.service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "main", isActive: false }], opts);
  assert.deepEqual(f.state.get("10"), { isActive: false, capacity: 7, priceAmountCents: 4200 });
  assert.equal(f.state.get("11").isActive, true);
  assert.deepEqual(f.calls.at(-1), ["revisions", "1", ["10"]]);
});
test("batch changes are applied in request order inside the catalog transaction", async () => {
  const f = fixture();
  const result = await f.service.setLocationServiceStatuses(tenant, "cut", [
    { locationSlug: "other", isActive: false }, { locationSlug: "main", isActive: false }
  ], opts);
  assert.deepEqual(f.calls.filter(call => call[0] === "mapping"), [["mapping", "11", false], ["mapping", "10", false]]);
  assert.deepEqual(result.locations.map(item => item.locationSlug), ["other", "main"]);
});
test("legacy enable requires explicit action and preserves other locations effective inactive", async () => {
  const f = fixture({ globalActive: false });
  await assert.rejects(f.service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "main", isActive: true }], opts), { statusCode: 409, code: "LEGACY_SERVICE_REACTIVATION_REQUIRED" });
  assert.equal(f.calls.some(call => call[0] === "normalize"), false);
  await f.service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "main", isActive: true }], { ...opts, reactivateLegacy: true });
  assert.equal(f.state.get("10").isActive, true); assert.equal(f.state.get("11").isActive, false);
  assert.equal(f.state.get("10").priceAmountCents, 4200); assert.deepEqual(f.calls.at(-1), ["revisions", "1", ["10", "11", "12"]]);
});
test("disabling an absent assignment is a no-op and queue mode admits queue feature only", async () => {
  const f = fixture();
  await f.service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "missing", isActive: false }], { ...opts, catalogMode: "queue" });
  assert.equal(f.state.has("12"), false); assert.ok(f.calls.some(call => call[0] === "queue-policy")); assert.ok(f.calls.some(call => call[1] === "queue"));
});
test("disabling a legacy inactive service never reactivates its shared record", async () => {
  const f = fixture({ globalActive: false });
  await f.service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "main", isActive: false }], opts);
  assert.equal(f.calls.some(call => call[0] === "global" || call[0] === "normalize"), false);
  assert.equal(f.state.get("11").isActive, true, "other legacy mapping must remain untouched");
});
test("rejects malformed, duplicate, unauthorized, unavailable and disallowed input", async () => {
  const f = fixture();
  for (const bad of [[], [{ locationSlug: "main", isActive: "false" }], [{ locationSlug: "main", isActive: true, price: 0 }], [{ locationSlug: "main", isActive: true }, { locationSlug: "main", isActive: false }]]) {
    await assert.rejects(f.service.setLocationServiceStatuses(tenant, "cut", bad, opts), { statusCode: 400 });
  }
  await assert.rejects(f.service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "inactive", isActive: true }], opts), { statusCode: 404 });
  await assert.rejects(fixture({ authorized: false }).service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "main", isActive: true }], opts), { statusCode: 403 });
  await assert.rejects(fixture({ allowed: false }).service.setLocationServiceStatuses(tenant, "cut", [{ locationSlug: "main", isActive: true }], opts), { statusCode: 403 });
});

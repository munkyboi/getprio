"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSandboxVerifiedPool } = require("../src/services/sandboxVerifiedPool");
const baseline = { clusterId: "11", databaseId: "22", roleId: "33", productionClusterId: "11", productionDatabaseId: "44", expiresAt: Date.now() + 60000 };
const good = { cluster_id: "11", database_id: "22", role_id: "33", rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, replica: false, can_create: false, inherited_elevated: false };
function fixture() {
  const calls = []; let state = { ...good }; let policy = { ...baseline }; let waitMs = 0;
  const client = { async query(sql) { calls.push(sql); if (sql === "work") return { rows: ["ok"] }; if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs)); return { rows: [state] }; }, release(value) { calls.push(["release", value]); } };
  const pool = { async connect() { calls.push("checkout"); return client; }, async end() { calls.push("end"); } };
  const wrapper = createSandboxVerifiedPool({ pool, loadBaseline: async () => { calls.push("baseline"); return policy; } });
  return { calls, wrapper, setState: (v) => { state = v; }, setPolicy: (v) => { policy = v; }, setDelay: (v) => { waitMs = v; } };
}
test("checks each checkout before work and does not expose the raw pool", async () => {
  const { wrapper, calls } = fixture(); assert.deepEqual(await wrapper.query("work"), { rows: ["ok"] });
  assert.equal(calls[0], "checkout"); assert.equal(calls[1], "baseline"); assert.match(calls[2], /pg_control_system/); assert.equal(calls[3], "work"); assert.deepEqual(calls[4], ["release", undefined]);
  await wrapper.query("work"); assert.equal(calls.filter((x) => x === "baseline").length, 2); assert.equal(wrapper.pool, undefined);
});
test("destroys a client when identity or role changes before the next checkout", async () => {
  const f = fixture(); await f.wrapper.query("work"); f.setState({ ...good, can_create: true });
  await assert.rejects(f.wrapper.query("work"), { message: "Sandbox database connection unavailable." });
  assert.deepEqual(f.calls.at(-1), ["release", true]); assert.equal(f.calls.filter((x) => x === "work").length, 1);
});
test("rejects changed baseline and releases its checked-out client", async () => {
  const f = fixture(); f.setPolicy({ ...baseline, databaseId: "99" }); await assert.rejects(f.wrapper.connect()); assert.deepEqual(f.calls.at(-1), ["release", true]);
});
test("destroys checked-out client if baseline cannot be loaded", async () => {
  let destroyed = false; const pool = { async connect() { return { release(value) { destroyed = value === true; } }; }, async end() {} }; const wrapper = createSandboxVerifiedPool({ pool, loadBaseline: async () => { throw Error("private"); } });
  await assert.rejects(wrapper.connect(), { message: "Sandbox database connection unavailable." }); assert.equal(destroyed, true);
});

test("destroys client if baseline expires while identity is checked", async () => {
  const f = fixture(); f.setPolicy({ ...baseline, expiresAt: Date.now() + 10 }); f.setDelay(30); await assert.rejects(f.wrapper.connect()); assert.deepEqual(f.calls.at(-1), ["release", true]);
});
test("only factory-created wrappers carry the process-local brand", () => {
  const { isSandboxVerifiedPool } = require("../src/services/sandboxVerifiedPool");
  const f = fixture();
  assert.equal(isSandboxVerifiedPool(f.wrapper), true);
  assert.equal(isSandboxVerifiedPool({ ...f.wrapper }), false);
  assert.equal(isSandboxVerifiedPool(null), false);
});

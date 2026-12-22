"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { buildSandboxAccountBaseline } = require("../src/services/sandboxAccountBaselineBuilder");
const hash = (a, b) => createHash("sha256").update(`${a}:${b}`).digest("hex");
const release = "a".repeat(40);
const row = { cluster_id: "1", database_id: "2", role_id: "3", replica: false };
const options = () => ({ client: { query: async () => ({ rows: [row] }) },
  base: { release, productionClusterId: "1", productionDatabaseId: "2", issuedAt: 900, expiresAt: 5000 },
  databaseFingerprint: hash("1", "2"), roleFingerprint: hash("1", "3"), release, now: () => 1000 });
test("binds account authority to measured production identity and base expiry", async () => {
  assert.deepEqual(JSON.parse(await buildSandboxAccountBaseline(options())),
    { version: 1, release, roleId: "3", issuedAt: 900, expiresAt: 5000 });
});
test("rejects wrong role, replica, different base, and expired base", async () => {
  for (const mutate of [o => { o.roleFingerprint = hash("1", "4"); },
    o => { o.client.query = async () => ({ rows: [{ ...row, replica: true }] }); },
    o => { o.base.productionDatabaseId = "4"; }, o => { o.base.expiresAt = 1000; }]) {
    const input = options(); mutate(input);
    await assert.rejects(buildSandboxAccountBaseline(input), /preparation failed/);
  }
});
test("rejects a changed identity between probes", async () => {
  const input = options(); let count = 0;
  input.client.query = async () => ({ rows: [{ ...row, role_id: ++count === 1 ? "3" : "4" }] });
  await assert.rejects(buildSandboxAccountBaseline(input), /preparation failed/);
});

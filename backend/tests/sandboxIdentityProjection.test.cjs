"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSandboxIdentityProjection } = require("../src/repositories/sandboxIdentityProjection");
const key = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const project = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const identity = { id: key, projectId: project, createdByUserId: "123", environment: "sandbox", scopes: ["queues:read"], rawKey: "never-copy" };
test("stores only non-secret sandbox identity fields", async () => {
  let params;
  const save = createSandboxIdentityProjection({ query: async (_sql, values) => { params = values; return { rows: [{ key_id: key }] }; } });
  await save(identity);
  assert.deepEqual(params, [key, project, "123"]);
  assert.ok(!JSON.stringify(params).includes("never-copy"));
});
test("rejects invalid environment, IDs and out-of-range actor before query", async () => {
  let calls = 0;
  const save = createSandboxIdentityProjection({ query: async () => { calls++; return { rows: [] }; } });
  for (const patch of [{ environment: "production" }, { id: "bad" }, { projectId: "bad" }, { createdByUserId: "0" }, { createdByUserId: "9223372036854775808" }]) {
    await assert.rejects(save({ ...identity, ...patch }), /projection failed/);
  }
  assert.equal(calls, 0);
});
test("fails closed on remapping conflict or unavailable sandbox database", async () => {
  await assert.rejects(createSandboxIdentityProjection({ query: async () => ({ rows: [] }) })(identity), /projection failed/);
  await assert.rejects(createSandboxIdentityProjection({ query: async () => { throw new Error("never-copy"); } })(identity), (error) => !error.message.includes("never-copy"));
});

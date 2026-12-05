"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSandboxKeyAuthorization } = require("../src/services/sandboxKeyAuthorization");
const hash = "a".repeat(64);
const active = () => ({ id: 1, developer_project_id: 2, created_by_user_id: 3, scopes: ["queues:read"], profile_slugs: ["main"] });

test("returns only the sandbox authorization fields from an authoritative read", async () => {
  let params;
  const authorize = createSandboxKeyAuthorization({ query: async (_sql, values) => { params = values; return { rows: [{ ...active(), secret_hash: "never-return", name: "private" }] }; } });
  assert.deepEqual(await authorize(hash), { id: "1", projectId: "2", createdByUserId: "3", environment: "sandbox", scopes: ["queues:read"], profileAccess: "selected", profileSlugs: ["main"] });
  assert.deepEqual(params, [hash]);
});
test("each check queries current authority so a revoked key stops working", async () => {
  let revoked = false;
  let calls = 0;
  const authorize = createSandboxKeyAuthorization({ query: async () => { calls++; return { rows: revoked ? [] : [active()] }; } });
  assert.ok(await authorize(hash));
  revoked = true;
  assert.equal(await authorize(hash), null);
  assert.equal(calls, 2);
});
test("only sandbox keys with active key, project and account qualify", async () => {
  let sql;
  const authorize = createSandboxKeyAuthorization({ query: async (text) => { sql = text; return { rows: [] }; } });
  assert.equal(await authorize(hash), null);
  assert.match(sql, /k\.environment = 'sandbox'/);
  for (const alias of ["k", "p", "a"]) assert.match(sql, new RegExp(`${alias}\\.status = 'active'`));
});
test("rejects malformed hashes without querying", async () => {
  const authorize = createSandboxKeyAuthorization({ query: async () => { throw new Error("unexpected"); } });
  for (const input of [undefined, "raw-key", "A".repeat(64), "a".repeat(63), "a".repeat(65)]) assert.equal(await authorize(input), null);
});
test("fails closed on ambiguous or invalid data and hides database errors", async () => {
  for (const rows of [[active(), active()], [{ ...active(), scopes: null }], [{ ...active(), profile_slugs: "all" }]]) {
    await assert.rejects(createSandboxKeyAuthorization({ query: async () => ({ rows }) })(hash), /unavailable/);
  }
  await assert.rejects(createSandboxKeyAuthorization({ query: async () => { throw new Error(`secret ${hash}`); } })(hash), (error) => !error.message.includes(hash));
});
test("empty profile selection preserves existing all-profile semantics", async () => {
  const authorize = createSandboxKeyAuthorization({ query: async () => ({ rows: [{ ...active(), profile_slugs: null }] }) });
  assert.equal((await authorize(hash)).profileAccess, "all");
});

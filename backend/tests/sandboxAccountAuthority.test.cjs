"use strict";
const test = require("node:test"); const assert = require("node:assert/strict");
const { createSandboxAccountAuthority } = require("../src/services/sandboxAccountAuthority");
const row = { project_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", user_id: "7", is_sandbox_test_account: true, unexpired: true, project_active: true, developer_active: true };
test("resolves exactly one eligible identity with parameterized lookup and no profile or credential fields", async () => {
  const resolve = createSandboxAccountAuthority({ query: async (sql, values) => { assert.match(sql, /LIMIT 2/); assert.deepEqual(values, ["sb_12345678"]); return { rows: [{ ...row, password_hash: "private", email: "private" }] }; } });
  assert.deepEqual(await resolve(" SB_12345678 "), { projectId: row.project_id, userId: "7" });
});
test("rejects malformed, missing, ambiguous, expired and ineligible accounts", async () => {
  let rows = []; let calls = 0; const resolve = createSandboxAccountAuthority({ query: async () => { calls++; return { rows }; } });
  assert.equal(await resolve("anything"), null); assert.equal(calls, 0);
  for (rows of [[], [row, row], [{ ...row, unexpired: false }], [{ ...row, unexpired: null }], [{ ...row, is_sandbox_test_account: false }], [{ ...row, project_active: false }], [{ ...row, developer_active: false }], [{ ...row, developer_active: null }], [{ ...row, user_id: "0" }], [{ ...row, project_id: "bad" }]]) assert.equal(await resolve("sb_12345678"), null);
});
test("does not disclose database failures", async () => {
  const resolve = createSandboxAccountAuthority({ query: async () => { throw new Error("private-value"); } });
  await assert.rejects(resolve("sb_12345678"), (error) => error.message === "Sandbox account authority unavailable.");
});

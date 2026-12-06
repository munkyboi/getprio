"use strict";
const test = require("node:test"); const assert = require("node:assert/strict");
const baselinePath = require.resolve("../src/services/sandboxAccountBaseline");
let verification = true, checks = 0, epoch = 1, advanceEpoch = false;
require.cache[baselinePath] = { id: baselinePath, filename: baselinePath, loaded: true, exports: {
  loadSandboxAccountBaseline: (release) => { assert.equal(release, "a".repeat(40)); return { issuedAt: epoch }; },
  verifySandboxAccountConnection: async () => { checks++; if (advanceEpoch) epoch++; return verification; }
} };
const { createSandboxAccountControlPlane } = require("../src/services/sandboxAccountControlPlane");
function fixture(rows) {
  let closed = 0;
  class Client {
    async connect() {}
    async end() { closed++; }
    async query(sql, values) {
      if (sql.startsWith("SELECT pg_is_in_recovery")) return { rows: [{ is_replica: false }] };
      if (sql.includes("FROM pg_settings")) return { rows: [{ name: "statement_timeout", setting: "3000" }, { name: "idle_in_transaction_session_timeout", setting: "3000" }] };
      if (sql.includes("FROM pg_roles r WHERE")) return { rows: [{ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, elevated_member: false, can_write: false }] };
      if (sql.startsWith("WITH guard AS")) { assert.match(sql, /has_column_privilege/); assert.deepEqual(values, ["sb_12345678"]); return { rows }; }
      return { rows: [] };
    }
  }
  const resolve = createSandboxAccountControlPlane({ connectionString: "postgres://fixture@127.0.0.1/fixture", Client, release: "a".repeat(40) });
  return { resolve, closed: () => closed };
}
test("returns only eligible identity and closes dedicated client", async () => {
  const f = fixture([{ safe: true, project_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", user_id: "7", is_sandbox_test_account: true, unexpired: true, project_active: true, developer_active: true }]);
  assert.deepEqual(await f.resolve("sb_12345678"), { projectId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", userId: "7" }); assert.equal(f.closed(), 1); assert.equal(checks, 2);
});
test("missing account returns null; unsafe privileges fail closed", async () => {
  const missing = fixture([{ safe: true, project_id: null }]); assert.equal(await missing.resolve("sb_12345678"), null);
  const unsafe = fixture([{ safe: false, project_id: null }]); await assert.rejects(unsafe.resolve("sb_12345678"), /unavailable/); assert.equal(unsafe.closed(), 1);
});
test("does not connect for invalid identifiers", async () => { const f = fixture([]); assert.equal(await f.resolve("invalid"), null); assert.equal(f.closed(), 0); });

test("rejects mismatched identity without running authority query", async () => {
  const f = fixture([{ safe: true, project_id: null }]); verification = false;
  try { await assert.rejects(f.resolve("sb_12345678"), /unavailable/); assert.equal(f.closed(), 1); } finally { verification = true; }
});
test("requires a release identity before constructing control plane", () => {
  assert.throws(() => createSandboxAccountControlPlane({ connectionString: "postgres://fixture@127.0.0.1/fixture", Client: class {} }), /release/);
});

test("rejects replaced protected evidence even when authority identity is unchanged", async () => {
  const f = fixture([{ safe: true, project_id: null }]); const original = epoch; advanceEpoch = true;
  try { await assert.rejects(f.resolve("sb_12345678"), /unavailable/); } finally { advanceEpoch = false; epoch = original; }
});

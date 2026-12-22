"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { measureSandboxAccountBaseline } = require("../src/services/sandboxAccountBaselineMeasurement");
const hash = (a,b) => createHash("sha256").update(`${a}:${b}`).digest("hex");
const release = "a".repeat(40);
function fixture() {
  const calls = [];
  const client = { connect: async () => calls.push("connect"), end: async () => calls.push("end"),
    query: async sql => { calls.push(sql); if (sql.includes("pg_settings")) return { rows: [
      { name: "statement_timeout", setting: "3000" }, { name: "idle_in_transaction_session_timeout", setting: "3000" }] };
    if (sql.includes("pg_control_system")) return { rows: [{ cluster_id:"1", database_id:"2", role_id:"3", replica:false }] }; return {}; } };
  return { calls, client, input: { createClient: () => client, release,
    databaseFingerprint: hash("1","2"), roleFingerprint: hash("1","3"),
    base: { release, productionClusterId:"1", productionDatabaseId:"2", issuedAt: Date.now()-1000, expiresAt: Date.now()+30000 } } };
}
test("measures a pinned identity in a bounded read-only transaction and closes it", async () => {
  const { input, calls } = fixture();
  assert.equal(JSON.parse(await measureSandboxAccountBaseline(input)).roleId, "3");
  assert.match(calls[1], /REPEATABLE READ READ ONLY/);
  assert.deepEqual(calls.slice(-2), ["ROLLBACK", "end"]);
});
test("closes and refuses output on failed identity or unsafe timeouts", async () => {
  for (const mutate of [f => { f.input.roleFingerprint = hash("1","4"); },
    f => { const query = f.client.query; f.client.query = async sql => sql.includes("pg_settings") ? { rows: [] } : query(sql); }]) {
    const f = fixture(); mutate(f);
    await assert.rejects(measureSandboxAccountBaseline(f.input), /measurement failed/);
    assert.deepEqual(f.calls.slice(-2), ["ROLLBACK", "end"]);
  }
});

"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const { createHash } = require("node:crypto");
const { buildSandboxBaseline } = require("../src/services/sandboxBaselineBuilder");
const hash = (a, b) => createHash("sha256").update(`${a}:${b}`).digest("hex");
const base = (db, role, name) => ({ cluster_id: "11", database_id: db, role_id: role, role_name: name, database_name: name, replica: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, can_create: false, inherited_elevated: false });
function fixture() {
  let prod = base("22", "33", "production"), sand = base("44", "55", "sandbox");
  function client(which) { return { async query(sql) { if (sql.includes("FROM pg_roles r WHERE")) return { rows: [{ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, can_connect: false, member_of_runtime: false }] }; if (sql.includes("AS elevated")) return { rows: [{ elevated: false }] }; return { rows: [which === "prod" ? prod : sand] }; } }; }
  return { production: client("prod"), sandbox: client("sand"), productionDatabaseFingerprint: hash("11", "22"), productionRoleFingerprint: hash("11", "33"), release: "a".repeat(40), setProd: (v) => { prod = v; }, setSand: (v) => { sand = v; } };
}
test("builds canonical short-lived data from independently checked connections", async () => {
  const f = fixture(); const raw = await buildSandboxBaseline(f); const value = JSON.parse(raw); assert.equal(raw, JSON.stringify(value)); assert.equal(value.databaseId, "44"); assert.equal(value.roleId, "55"); assert.ok(value.expiresAt - value.issuedAt <= 900000);
});
test("rejects wrong production fingerprint, same database, privileged sandbox and replica", async () => {
  let f = fixture(); await assert.rejects(buildSandboxBaseline({ ...f, productionDatabaseFingerprint: "a".repeat(64) }));
  f = fixture(); f.setSand(base("22", "55", "sandbox")); await assert.rejects(buildSandboxBaseline(f));
  f = fixture(); f.setSand({ ...base("44", "55", "sandbox"), can_create: true }); await assert.rejects(buildSandboxBaseline(f));
  f = fixture(); f.setProd({ ...base("22", "33", "production"), replica: true }); await assert.rejects(buildSandboxBaseline(f));
});
test("sanitizes query failures", async () => { const f = fixture(); f.production.query = async () => { throw Error("private"); }; await assert.rejects(buildSandboxBaseline(f), { message: "Sandbox baseline preparation failed." }); });

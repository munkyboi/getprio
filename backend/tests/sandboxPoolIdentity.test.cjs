"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { verifySandboxConnection } = require("../src/services/sandboxPoolIdentity");
const baseline = { clusterId: "11", databaseId: "22", roleId: "33", productionClusterId: "11", productionDatabaseId: "44" };
const good = { cluster_id: "11", database_id: "22", role_id: "33", rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, replica: false, can_create: false, inherited_elevated: false };
const client = (row) => ({ async query() { return { rows: [row] }; } });
test("accepts a matching restricted primary client", async () => { assert.equal(await verifySandboxConnection(client(good), baseline), true); });
test("rejects identity drift and production database", async () => {
  for (const field of ["cluster_id", "database_id", "role_id"]) await assert.rejects(verifySandboxConnection(client({ ...good, [field]: "99" }), baseline));
  await assert.rejects(verifySandboxConnection(client(good), { ...baseline, productionDatabaseId: "22" }));
});
test("rejects elevated, inherited, CREATE, replica and missing evidence", async () => {
  for (const field of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls", "replica", "can_create", "inherited_elevated"]) {
    await assert.rejects(verifySandboxConnection(client({ ...good, [field]: true }), baseline));
    await assert.rejects(verifySandboxConnection(client({ ...good, [field]: null }), baseline));
  }
});
test("sanitizes invalid baseline and query failures", async () => {
  await assert.rejects(verifySandboxConnection(client(good), { ...baseline, roleId: "x" }), { message: "Sandbox database verification failed." });
  await assert.rejects(verifySandboxConnection({ async query() { throw Error("private"); } }, baseline), { message: "Sandbox database verification failed." });
});

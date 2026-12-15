"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSandboxControlConfig, startControlFromEnv } = require("../src/sandboxControlServer");
const base = { SANDBOX_CONTROL_SOCKET_DIR: "/private/control", SANDBOX_CONTROL_GROUP_ID: "123", SANDBOX_CONTROL_TOKEN: "T".repeat(43), SANDBOX_CONTROL_DATABASE_URL: "postgres://127.0.0.1/control", SANDBOX_CONTROL_RELEASE: "a".repeat(40), DEVELOPER_API_KEY_PEPPER: "dedicated-pepper", JWT_SECRET: "jwt-secret" };
test("only explicitly starts with dedicated config and uses issuance pepper precedence", async () => {
  let actual;
  class FakeClient {}
  const result = await startControlFromEnv(base, { Client: FakeClient, queryFactory: () => async (sql) => sql.includes("developer_api_keys") ? ({ rows: [] }) : ({ rows: [{ ready: 1 }] }), start: async (options) => { actual = options; return "started"; } });
  assert.equal(result, "started");
  assert.equal(actual.pepper, "dedicated-pepper");
  assert.equal(actual.groupId, 123);
  assert.equal(actual.Client, FakeClient);
  assert.equal(loadSandboxControlConfig({ ...base, DEVELOPER_API_KEY_PEPPER: "" }).pepper, "jwt-secret");
});
test("fails closed on missing secrets or malformed unsafe paths and groups", () => {
  for (const patch of [{ SANDBOX_CONTROL_SOCKET_DIR: "relative" }, { SANDBOX_CONTROL_SOCKET_DIR: "/a/../b" }, { SANDBOX_CONTROL_GROUP_ID: "0" }, { SANDBOX_CONTROL_GROUP_ID: "4x" }, { SANDBOX_CONTROL_TOKEN: "short" }, { SANDBOX_CONTROL_DATABASE_URL: "" }, { DEVELOPER_API_KEY_PEPPER: "", JWT_SECRET: "" }]) {
    assert.throws(() => loadSandboxControlConfig({ ...base, ...patch }), /Invalid sandbox control configuration/);
  }
});
test("never exposes secrets when configuration fails", () => {
  assert.throws(() => loadSandboxControlConfig({ ...base, SANDBOX_CONTROL_GROUP_ID: base.SANDBOX_CONTROL_TOKEN }), (error) => !error.message.includes(base.SANDBOX_CONTROL_TOKEN));
});

test("does not open listener if authority readiness fails", async () => {
  let opened = false;
  class FakeClient {}
  await assert.rejects(startControlFromEnv(base, { Client: FakeClient,
    queryFactory: () => async () => { throw new Error("unavailable"); },
    start: async () => { opened = true; } }));
  assert.equal(opened, false);
});
test("fails closed on invalid readiness response", async () => {
  class FakeClient {}
  await assert.rejects(startControlFromEnv(base, { Client: FakeClient,
    queryFactory: () => async () => ({ rows: [{ ready: 0 }] }), start: async () => {} }), /readiness/);
});

test("does not listen if authority lookup privileges are missing", async () => {
  let opened = false;
  class FakeClient {}
  await assert.rejects(startControlFromEnv(base, { Client: FakeClient,
    queryFactory: () => async (sql) => { if (sql.includes("developer_api_keys")) throw new Error("denied"); return { rows: [{ ready: 1 }] }; },
    start: async () => { opened = true; } }));
  assert.equal(opened, false);
});

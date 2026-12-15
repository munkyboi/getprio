"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { startSandboxKeyControlPlane, createPrimaryQuery, createPrimaryClientFactory, createSandboxKeyQuery } = require("../src/services/sandboxKeyControlPlane");
const { createSandboxKeyClient } = require("../src/services/sandboxKeyTransport");
const token = "T".repeat(43);
const raw = "gpk_sbx_" + "a".repeat(43);
const pepper = "synthetic-pepper";
const hash = crypto.scryptSync(raw, pepper, 32).toString("hex");
const row = { id: 1, developer_project_id: 2, created_by_user_id: 3, scopes: ["read"], profile_slugs: [] };
function clients(state) {
  return () => ({
    connect: async () => {}, end: async () => {},
    query: async (sql, params) => {
      state.queries.push(sql);
      if (sql.startsWith("SELECT pg_is_in_recovery")) return { rows: [{ is_replica: !!state.replica }] };
      if (sql.startsWith("SELECT name, setting FROM pg_settings")) return { rows: [{ name: "statement_timeout", setting: state.unsafeTimeout ? "0" : "3000" }, { name: "idle_in_transaction_session_timeout", setting: "3000" }] };
      if (sql.startsWith("SELECT r.rolsuper")) return { rows: [{ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, elevated_member: false, can_write: !!state.canWrite }] };
      if (sql.includes("FROM developer_api_keys")) {
        assert.deepEqual(params, [hash]);
        return { rows: state.revoked ? [] : [row] };
      }
      return { rows: [] };
    }
  });
}
test("private socket composes fresh primary reads, hash parity and immediate revocation", async (t) => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "sandbox-control-"));
  await fs.chmod(dir, 0o710);
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const state = { queries: [] };
  class SyntheticClient { constructor() { return clients(state)(); } }
  const { server, socketPath } = await startSandboxKeyControlPlane({ directory: dir, groupId: process.getgid(), token, pepper, connectionString: "postgres://127.0.0.1/control", Client: SyntheticClient, release: "a".repeat(40) },
    { loadBaseline: () => ({ roleId: "123" }), verifyConnection: async () => true });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const lookup = createSandboxKeyClient({ socketPath, token });
  assert.equal((await lookup(raw)).projectId, "2");
  state.revoked = true;
  assert.equal(await lookup(raw), null);
  assert.equal(state.queries.filter((sql) => sql.startsWith("BEGIN")).length, 2);
  assert.equal(state.queries.filter((sql) => sql === "COMMIT").length, 2);
});
test("replicas, reused clients and query failures fail closed without leaking details", async () => {
  const state = { replica: true, queries: [] };
  const query = createPrimaryQuery({ createClient: clients(state) });
  await assert.rejects(query("SELECT secret", [raw]), (error) => !error.message.includes(raw));
  assert.ok(state.queries.includes("ROLLBACK"));
  const client = clients({ queries: [] })();
  const reused = createPrimaryQuery({ createClient: () => client });
  await reused("SELECT 1", []);
  await assert.rejects(reused("SELECT 1", []), /unavailable/);
  const unavailable = createPrimaryQuery({ createClient: () => ({ connect: async () => { throw new Error(raw); }, query: async () => {}, end: async () => {} }) });
  await assert.rejects(unavailable("SELECT 1", []), (error) => !error.message.includes(raw));
});

test("key authority verifies its pinned role before and after each lookup", async () => {
  const state = { queries: [] }; let checks = 0; let role = "123";
  class SyntheticClient { constructor() { return clients(state)(); } }
  const query = createSandboxKeyQuery({ connectionString: "postgres://127.0.0.1/control", Client: SyntheticClient, release: "a".repeat(40) },
    { loadBaseline: () => ({ roleId: role }), verifyConnection: async () => { checks++; if (checks === 1) role = "456"; return true; } });
  await assert.rejects(query("SELECT 1", []), /unavailable/);
  assert.equal(checks, 1);
  assert.ok(state.queries.includes("ROLLBACK"));
});

test("sets bounded client/server timeouts and rejects write-capable roles", async () => {
  let options;
  class SyntheticClient { constructor(value) { options = value; return clients({ queries: [] })(); } }
  createPrimaryClientFactory({ connectionString: "postgres://127.0.0.1/control", Client: SyntheticClient, timeoutMs: 500 })();
  assert.equal(options.connectionTimeoutMillis, 500);
  assert.equal(options.query_timeout, 1500);
  assert.equal(options.statement_timeout, 500);
  assert.equal(options.idle_in_transaction_session_timeout, 500);
  const state = { queries: [], canWrite: true };
  await assert.rejects(createPrimaryQuery({ createClient: clients(state) })("SELECT 1", []), /unavailable/);
  assert.ok(state.queries.includes("ROLLBACK"));
});

test("rejects URL timeout overrides, duplicate ssl modes and non-Postgres URLs", () => {
  class SyntheticClient {}
  for (const connectionString of ["postgres://127.0.0.1/control?statement_timeout=0", "postgres://127.0.0.1/control?query_timeout=60000", "postgres://127.0.0.1/control?options=-c", "postgres://127.0.0.1/control?sslmode=require&sslmode=disable", "http://localhost/control"]) {
    assert.throws(() => createPrimaryClientFactory({ connectionString, Client: SyntheticClient, timeoutMs: 500 }), /Invalid/);
  }
});

test("rejects disabled effective server timeout before key lookup", async () => {
  const state = { queries: [], unsafeTimeout: true };
  await assert.rejects(createPrimaryQuery({ createClient: clients(state) })("SELECT secret", []), /unavailable/);
  assert.ok(state.queries.includes("ROLLBACK"));
  assert.ok(!state.queries.includes("SELECT secret"));
});

test("requires verified TLS for remote databases and rejects weak TLS modes", () => {
  class SyntheticClient {}
  for (const connectionString of ["postgres://db.example/control", "postgres://db.example/control?sslmode=disable", "postgres://db.example/control?sslmode=no-verify", "postgres://127.0.0.1/control?sslmode=no-verify", "postgres://localhost/control"]) {
    assert.throws(() => createPrimaryClientFactory({ connectionString, Client: SyntheticClient, timeoutMs: 500 }), /Invalid/);
  }
  assert.doesNotThrow(() => createPrimaryClientFactory({ connectionString: "postgres://db.example/control?sslmode=verify-full", Client: SyntheticClient, timeoutMs: 500 }));
  assert.doesNotThrow(() => createPrimaryClientFactory({ connectionString: "postgres://127.0.0.1/control?sslmode=disable", Client: SyntheticClient, timeoutMs: 500 }));
});

test("duplicate client rejection cannot close an active authorization", async () => {
  let release;
  let ended = 0;
  const original = clients({ queries: [] })();
  const initialQuery = original.query;
  original.end = async () => { ended++; };
  original.query = async (sql, params) => {
    if (sql === "SELECT hold") await new Promise((resolve) => { release = resolve; });
    return initialQuery(sql, params);
  };
  const query = createPrimaryQuery({ createClient: () => original });
  const active = query("SELECT hold", []);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(query("SELECT hold", []), /unavailable/);
  assert.equal(ended, 0);
  release();
  await active;
  assert.equal(ended, 1);
});

test("optional connection verifier fences query and preserves normal key defaults", async () => {
  const state = { queries: [] }; let checks = 0;
  const query = createPrimaryQuery({ createClient: clients(state), verifyClient: async () => { checks++; return checks < 2; } });
  await assert.rejects(query("SELECT 1", []), /unavailable/); assert.equal(checks, 2); assert.ok(state.queries.includes("ROLLBACK")); assert.ok(!state.queries.includes("COMMIT"));
});

"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const Module = require("node:module");
const original = Module._load; let calls = []; let failSettings = false; let failClose = false;
class Client {
  constructor(config) { calls.push(["new", config]); }
  async connect() { calls.push("connect"); }
  async query(sql) { calls.push(sql); if (sql.includes("pg_settings")) return { rows: [{ name: "statement_timeout", setting: failSettings ? "0" : "1000" }, { name: "idle_in_transaction_session_timeout", setting: "1000" }] }; return { rows: [] }; }
  async end() { calls.push("end"); if (failClose) throw Error("private"); }
}
Module._load = function(name, parent) { if (parent.filename.endsWith("/sandboxBaselineMeasurement.js") && name === "pg") return { Client }; if (parent.filename.endsWith("/sandboxBaselineMeasurement.js") && name === "./sandboxBaselineBuilder") return { buildSandboxBaseline: async () => { calls.push("build"); return '{"version":1}'; } }; return original.apply(this, arguments); };
const { measureSandboxBaseline } = require("../src/services/sandboxBaselineMeasurement"); Module._load = original;
const options = { productionUrl: "postgres://user@127.0.0.1/prod", sandboxUrl: "postgres://user@127.0.0.1/sandbox", timeoutMs: 1000 };
test.beforeEach(() => { calls = []; failSettings = false; failClose = false; });
test("uses two fresh bounded read-only clients and closes both", async () => {
  assert.equal(await measureSandboxBaseline(options), '{"version":1}');
  assert.equal(calls.filter(x => x === "connect").length, 2); assert.equal(calls.filter(x => x === "ROLLBACK").length, 2); assert.equal(calls.filter(x => x === "end").length, 2);
  assert.equal(calls.filter(x => typeof x === "string" && x.startsWith("BEGIN") && x.includes("READ ONLY")).length, 2);
  for (const x of calls.filter(Array.isArray)) { assert.equal(x[1].statement_timeout, 1000); assert.equal(x[1].connectionTimeoutMillis, 1000); }
});
test("rejects weak effective timeouts before measurement and closes client", async () => {
  failSettings = true; await assert.rejects(measureSandboxBaseline(options), { message: "Sandbox baseline measurement failed." }); assert.equal(calls.includes("build"), false); assert.equal(calls.filter(x => x === "end").length, 1);
});
test("rejects URI overrides and cleanup failure without leaking details", async () => {
  await assert.rejects(measureSandboxBaseline({ ...options, productionUrl: "postgres://user@127.0.0.1/prod?statement_timeout=0" }), /measurement failed/); assert.equal(calls.length, 0);
  failClose = true; await assert.rejects(measureSandboxBaseline(options), { message: "Sandbox baseline measurement failed." }); assert.equal(calls.filter(x => x === "end").length, 2);
});

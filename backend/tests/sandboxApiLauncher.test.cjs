"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { prepareSandboxApi } = require("../src/services/sandboxApiLauncher");
const keys = ["SANDBOX_ISOLATED_RUNTIME", "NODE_ENV", "API_ENVIRONMENT", "DEVELOPER_WEBHOOK_DISPATCH_ENABLED", "DATABASE_URL", "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "LD_LIBRARY_PATH"];
async function inSandbox(fn) {
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, { SANDBOX_ISOLATED_RUNTIME: "true", NODE_ENV: "production", API_ENVIRONMENT: "sandbox", DEVELOPER_WEBHOOK_DISPATCH_ENABLED: "false", DATABASE_URL: "postgres://synthetic" });
  try { await fn(); } finally { for (const key of keys) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } }
}
function fixture(steps) {
  const pool = { async end() { steps.push("close pool"); } }; const auth = () => {}; const router = {};
  const options = { preflight: { async beforeImports() { steps.push("preflight"); return true; }, async verifyPool(value) { steps.push("verify pool"); assert.equal(value, pool); return true; } }, async loadPool() { steps.push("load pool"); return pool; }, async loadModules(value) { steps.push("load router"); assert.equal(value, pool); return { createSandboxKeyAuthentication() { steps.push("auth"); return auth; }, createSandboxDeveloperApiRouter(input) { steps.push("sandbox router"); assert.deepEqual(input, { authenticate: auth }); return router; } }; }, lookup() {}, project() {}, consume() {} };
  return { options, router, pool };
}
test("preflight and pool proof precede sandbox router load", () => inSandbox(async () => {
  const steps = []; const { options, router, pool } = fixture(steps);
  assert.deepEqual(await prepareSandboxApi(options), { router, pool });
  assert.deepEqual(steps, ["preflight", "load pool", "verify pool", "load router", "auth", "sandbox router"]);
}));
test("failure or inconclusive proof prevents loading routes", () => inSandbox(async () => {
  const steps = []; const { options } = fixture(steps);
  options.preflight.verifyPool = async () => false;
  await assert.rejects(prepareSandboxApi(options), { message: "Sandbox launcher preparation failed." });
  assert.deepEqual(steps, ["preflight", "load pool", "close pool"]);
}));
test("process environment mutation fails before pool import", () => inSandbox(async () => {
  const steps = []; const { options } = fixture(steps);
  options.preflight.beforeImports = async () => { process.env.DATABASE_URL = "postgres://different"; return true; };
  await assert.rejects(prepareSandboxApi(options));
  assert.deepEqual(steps, []);
}));
test("unsafe preloads or production mode fail before preflight", () => inSandbox(async () => {
  const steps = []; const { options } = fixture(steps);
  process.env.NODE_OPTIONS = "--require=unsafe";
  await assert.rejects(prepareSandboxApi(options));
  delete process.env.NODE_OPTIONS; process.env.API_ENVIRONMENT = "production";
  await assert.rejects(prepareSandboxApi(options));
  assert.deepEqual(steps, []);
}));

test("factory environment mutation closes the verified pool", () => inSandbox(async () => {
  const steps = []; const { options } = fixture(steps);
  options.loadModules = async () => ({ createSandboxKeyAuthentication() { process.env.DATABASE_URL = "postgres://changed"; return () => {}; }, createSandboxDeveloperApiRouter() { return {}; } });
  await assert.rejects(prepareSandboxApi(options));
  assert.deepEqual(steps, ["preflight", "load pool", "verify pool", "close pool"]);
}));

test("hung pool teardown fails generically within its deadline", () => inSandbox(async () => {
  const steps = []; const { options } = fixture(steps);
  options.loadPool = async () => ({ end: () => new Promise(() => {}) });
  options.preflight.verifyPool = async () => false;
  const started = Date.now();
  await assert.rejects(prepareSandboxApi(options), { message: "Sandbox launcher preparation failed." });
  assert.ok(Date.now() - started < 2500);
}));

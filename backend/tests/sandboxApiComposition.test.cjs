"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { composeSandboxApi } = require("../src/services/sandboxApiComposition");
const safeEnv = () => ({ SANDBOX_ISOLATED_RUNTIME: "true", NODE_ENV: "production", API_ENVIRONMENT: "sandbox", DEVELOPER_WEBHOOK_DISPATCH_ENABLED: "false" });
const noop = async () => {};
const pass = async () => true;
const deps = () => ({ environment: safeEnv(), lookup: noop, project: noop, consume: noop, preflight: pass, load: noop });
test("unsafe environment fails before preflight and imports", async () => {
  let touched = false;
  const options = { ...deps(), environment: { ...safeEnv(), API_ENVIRONMENT: "production" }, preflight: async () => { touched = true; }, load: async () => { touched = true; } };
  await assert.rejects(composeSandboxApi(options));
  assert.equal(touched, false);
});
test("failed preflight cannot import router or database", async () => {
  let loaded = false;
  await assert.rejects(composeSandboxApi({ ...deps(), preflight: async () => { throw Error("private failure"); }, load: async () => { loaded = true; } }), (error) => error.message === "Sandbox API preparation failed.");
  assert.equal(loaded, false);
});
test("after preflight, only sandbox factory receives constructed authentication", async () => {
  const steps = []; const middleware = () => {}; const router = {};
  const options = { ...deps(), preflight: async () => { steps.push("preflight"); return true; }, load: async () => {
    steps.push("load");
    return { createSandboxKeyAuthentication(input) { steps.push("auth"); assert.equal(input.lookup, options.lookup); assert.equal(input.project, options.project); assert.equal(input.consume, options.consume); return middleware; }, createSandboxDeveloperApiRouter(input) { steps.push("sandbox router"); assert.deepEqual(input, { authenticate: middleware }); return router; } };
  } };
  assert.equal(await composeSandboxApi(options), router);
  assert.deepEqual(steps, ["preflight", "load", "auth", "sandbox router"]);
});
test("missing dependencies and wrong modules fail closed", async () => {
  let called = false;
  await assert.rejects(composeSandboxApi({ ...deps(), project: null, preflight: async () => { called = true; } }));
  assert.equal(called, false);
  await assert.rejects(composeSandboxApi({ ...deps(), load: async () => ({ createDeveloperApiRouter() {} }) }));
});

test("inconclusive preflight is not accepted", async () => {
  let loaded = false;
  await assert.rejects(composeSandboxApi({ ...deps(), preflight: async () => undefined, load: async () => { loaded = true; } }));
  assert.equal(loaded, false);
});

test("module-load errors are sanitized", async () => {
  await assert.rejects(composeSandboxApi({ ...deps(), load: async () => { throw Error("private value"); } }), (error) => error.message === "Sandbox API preparation failed.");
});

test("factory errors are sanitized", async () => {
  const load = async () => ({ createSandboxKeyAuthentication() { throw Error("private value"); }, createSandboxDeveloperApiRouter() {} });
  await assert.rejects(composeSandboxApi({ ...deps(), load }), (error) => error.message === "Sandbox API preparation failed.");
});

test("asynchronous router failure is sanitized", async () => {
  const load = async () => ({ createSandboxKeyAuthentication() { return () => {}; }, async createSandboxDeveloperApiRouter() { throw Error("private async value"); } });
  await assert.rejects(composeSandboxApi({ ...deps(), load }), (error) => error.message === "Sandbox API preparation failed.");
});

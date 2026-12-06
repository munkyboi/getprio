"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSandboxKeyAuthentication } = require("../src/middleware/sandboxKeyAuthentication");
const raw = "gpk_sbx_" + "a".repeat(43);
const identity = { id: "1", projectId: "2", createdByUserId: "3", environment: "sandbox", scopes: ["queues:read"], profileAccess: "all", profileSlugs: [] };
const okRate = { limit: 10, remaining: 9, windowSeconds: 60 };
async function execute(middleware, headers = { authorization: `Bearer ${raw}` }, method = "GET") {
  const req = { headers, method };
  const headersOut = {};
  let failure;
  await middleware(req, { setHeader: (name, value) => { headersOut[name] = value; } }, (error) => { failure = error; });
  return { req, headersOut, failure };
}
test("valid key gets sandbox identity and sandbox-local rate check", async () => {
  let rateArgs;
  const result = await execute(createSandboxKeyAuthentication({ project: async () => {}, lookup: async (value) => { assert.equal(value, raw); return identity; }, consume: async (args) => { rateArgs = args; return okRate; } }), undefined, "POST");
  assert.equal(result.failure, undefined);
  assert.deepEqual(result.req.apiKey, identity);
  assert.deepEqual(rateArgs, { projectId: "2", environment: "sandbox", kind: "write" });
  assert.equal(result.headersOut["RateLimit-Remaining"], "9");
});
test("missing, ambiguous and live keys fail before any internal call", async () => {
  let calls = 0;
  const middleware = createSandboxKeyAuthentication({ project: async () => {}, lookup: async () => { calls++; return identity; }, consume: async () => okRate });
  assert.equal((await execute(middleware, {})).failure.statusCode, 401);
  assert.equal((await execute(middleware, { "x-api-key": raw, authorization: `Bearer ${raw}` })).failure.statusCode, 400);
  assert.equal((await execute(middleware, { authorization: `Bearer gpk_live_${"a".repeat(43)}` })).failure.statusCode, 401);
  assert.equal(calls, 0);
});
test("revoked key, control-plane failure and malformed responses fail closed", async () => {
  for (const [value, status] of [[null, 401], [{ ...identity, environment: "production" }, 503], [{ ...identity, scopes: "all" }, 503]]) {
    const result = await execute(createSandboxKeyAuthentication({ project: async () => {}, lookup: async () => value, consume: async () => okRate }));
    assert.equal(result.failure.statusCode, status);
    assert.equal(result.req.apiKey, undefined);
  }
  const result = await execute(createSandboxKeyAuthentication({ project: async () => {}, lookup: async () => { throw new Error(raw); }, consume: async () => okRate }));
  assert.equal(result.failure.statusCode, 503);
  assert.ok(!result.failure.message.includes(raw));
});
test("rate limit is enforced before exposing identity", async () => {
  const middleware = createSandboxKeyAuthentication({ project: async () => {}, lookup: async () => identity, consume: async () => { throw Object.assign(new Error(raw), { retryAfterSeconds: 12, rateLimit: {} }); } });
  const result = await execute(middleware);
  assert.equal(result.failure.statusCode, 429);
  assert.equal(result.headersOut["Retry-After"], "12");
  assert.equal(result.req.apiKey, undefined);
  assert.ok(!result.failure.message.includes(raw));
});

test("invalid limits and unavailable limiter fail closed", async () => {
  for (const outcome of [{ limit: 0, remaining: 0, windowSeconds: 60 }, { limit: 1, remaining: 2, windowSeconds: 60 }, null]) {
    const result = await execute(createSandboxKeyAuthentication({ project: async () => {}, lookup: async () => identity, consume: async () => outcome }));
    assert.equal(result.failure.statusCode, 503);
    assert.equal(result.req.apiKey, undefined);
  }
  const result = await execute(createSandboxKeyAuthentication({ project: async () => {}, lookup: async () => identity, consume: async () => { throw new Error(raw); } }));
  assert.equal(result.failure.statusCode, 503);
  assert.ok(!result.failure.message.includes(raw));
});

test("projects only validated authority identity and fails closed on projection errors", async () => {
  let projections = 0;
  let rates = 0;
  const deny = createSandboxKeyAuthentication({ lookup: async () => null, project: async () => { projections++; }, consume: async () => { rates++; return okRate; } });
  assert.equal((await execute(deny)).failure.statusCode, 401);
  assert.equal(projections, 0);
  const failed = createSandboxKeyAuthentication({ lookup: async () => identity, project: async (value) => { projections++; assert.equal(value, identity); throw new Error(raw); }, consume: async () => { rates++; return okRate; } });
  const result = await execute(failed);
  assert.equal(result.failure.statusCode, 503);
  assert.equal(result.req.apiKey, undefined);
  assert.ok(!result.failure.message.includes(raw));
  assert.equal(projections, 1);
  assert.equal(rates, 0);
});
test("requires a projection dependency", () => {
  assert.throws(() => createSandboxKeyAuthentication({ lookup: async () => null, consume: async () => okRate }), /required/);
});

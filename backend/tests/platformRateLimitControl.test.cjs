const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { requireWithMocks } = require("./testSupport.cjs");
const middleware = require("../src/services/platformRateLimitMiddleware");
const permissions = require("../src/services/permissions");
const { isLocalDevelopmentProfile } = require("../src/services/localRateLimitPolicy");
const { createCsrfProtection } = require("../src/middleware/csrfProtection");
const { LOCAL_ACCESS_COOKIE, CSRF_COOKIE, signCsrfToken } = require("../src/services/browserSessionService");

async function withServer(app, run) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

function platformRouterForTest(policy) {
  return requireWithMocks("../src/routes/platformRoutes", {
    "../middleware/auth": {
      authenticate: (req, _res, next) => {
        const role = req.get("x-test-role");
        if (!role) return next(Object.assign(new Error("Authentication required."), { statusCode: 401 }));
        req.user = { _id: 7, roles: [role], mfaEnabled: req.get("x-test-mfa") === "yes" };
        req.auth = { sessionId: "8", session: { mfaVerifiedAt: req.get("x-test-mfa") === "yes" ? new Date() : null } };
        next();
      },
      requirePlatformPermission: (permission) => (req, _res, next) => {
        try { permissions.assertPermission(req.user, permission); next(); } catch (error) { next(error); }
      }
    },
    "../middleware/idempotency": { requireIdempotency: () => (req, res, next) => {
      if (!req.get("idempotency-key")) return res.status(400).json({ code: "IDEMPOTENCY_REQUIRED" });
      next();
    } },
    "../services/platformRateLimitPolicy": policy
  });
}

test("only exact authenticated recovery and dedicated auth paths survive an exhausted aggregate bucket", async () => {
  const app = express();
  app.use("/api", middleware.createRecoveryLimiter({ limit: 3 }));
  app.use("/api", middleware.createRecoveryMutationLimiter({ limit: 2 }));
  app.use("/api", middleware.createAggregateLimiter({ limit: 2 }));
  app.use((_req, res) => res.json({ ok: true }));
  await withServer(app, async (root) => {
    for (let n = 0; n < 2; n++) assert.equal((await fetch(`${root}/api/public/vendors`)).status, 200);
    const blocked = await fetch(`${root}/api/public/vendors`);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("x-getprio-rate-limit-class"), "aggregate-api");
    assert.equal((await blocked.json()).code, "AGGREGATE_API_RATE_LIMITED");
    assert.ok(blocked.headers.get("ratelimit-limit") || blocked.headers.get("ratelimit"));
    assert.ok(blocked.headers.get("retry-after"));
    for (const path of ["/api/auth/me", "/api/v1/auth/me"]) assert.equal((await fetch(root + path)).status, 200);
    for (const path of ["/api/mobile/auth/me", "/api/authentic/me", "/api/platform/rate-limit-recovery/extra",
      "/api/v1/platform/rate-limit-recovery/extra", "/api/v1/platform/rate-limit-recovery/"]) {
      assert.equal((await fetch(root + path)).headers.get("x-getprio-rate-limit-class"), "aggregate-api");
    }
    assert.equal((await fetch(`${root}/api/platform/rate-limit-recovery?refresh=1`)).status, 200);
    assert.equal((await fetch(`${root}/api/v1/platform/rate-limit-recovery`, { method: "PUT" })).status, 200);
    assert.equal((await fetch(`${root}/api/platform/rate-limit-recovery`, { method: "DELETE" })).status, 200);
    const recoveryBlocked = await fetch(`${root}/api/v1/platform/rate-limit-recovery`);
    assert.equal(recoveryBlocked.status, 429);
    assert.equal(recoveryBlocked.headers.get("x-getprio-rate-limit-class"), "platform-recovery");
    assert.equal((await fetch(`${root}/api/platform/rate-limit-recovery`, { method: "POST" })).headers.get("x-getprio-rate-limit-class"), "aggregate-api");
  });
});

test("mounted Platform recovery aliases keep authorization and share strict caps after aggregate exhaustion", async () => {
  const calls = [];
  const policy = {
    getStatus: async () => { calls.push("read"); return { effectiveLimit: 1000 }; },
    change: async (input) => { calls.push(input); return { effectiveLimit: input.reset ? 1000 : input.limit }; }
  };
  const router = platformRouterForTest(policy);
  const app = express();
  app.use("/api", middleware.createRecoveryLimiter({ limit: 8 }));
  app.use("/api", middleware.createRecoveryMutationLimiter({ limit: 2 }));
  app.use("/api", middleware.createAggregateLimiter({ limit: 1 }));
  app.use(express.json());
  app.use("/api/platform", router);
  app.use("/api/v1/platform", router);
  app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ code: error.code }));
  await withServer(app, async (root) => {
    const canonical = `${root}/api/platform/rate-limit-recovery`;
    const alias = `${root}/api/v1/platform/rate-limit-recovery`;
    const admin = { "x-test-role": "platform_admin", "x-test-mfa": "yes" };
    assert.equal((await fetch(`${root}/api/public/vendors`)).status, 404);
    assert.equal((await fetch(`${root}/api/public/vendors`)).status, 429);
    assert.equal((await fetch(canonical, { headers: admin })).status, 200);
    assert.equal((await fetch(alias, { headers: admin })).status, 200);
    assert.equal((await fetch(alias, { headers: { ...admin, "x-test-role": "vendor_admin" } })).status, 403);
    assert.equal((await fetch(canonical)).status, 401);
    assert.equal((await fetch(canonical, { method: "PUT", headers: { ...admin, "idempotency-key": "one",
      "content-type": "application/json" }, body: JSON.stringify({ limit: 2000 }) })).status, 200);
    assert.equal((await fetch(alias, { method: "DELETE", headers: { ...admin, "idempotency-key": "two" } })).status, 200);
    const mutationBlocked = await fetch(alias, { method: "PUT", headers: { ...admin, "idempotency-key": "three" } });
    assert.equal(mutationBlocked.status, 429);
    assert.equal(mutationBlocked.headers.get("x-getprio-rate-limit-class"), "platform-recovery-mutation");
    assert.equal((await fetch(alias, { headers: admin })).status, 200);
    const recoveryBlocked = await fetch(canonical, { headers: admin });
    assert.equal(recoveryBlocked.status, 429);
    assert.equal(recoveryBlocked.headers.get("x-getprio-rate-limit-class"), "platform-recovery");
    for (const path of ["/api/v1/platform/rate-limit-recovery/extra", "/api/v1/platform/rate-limit-recovery/"]) {
      assert.equal((await fetch(root + path, { headers: admin })).headers.get("x-getprio-rate-limit-class"), "aggregate-api");
    }
    assert.equal((await fetch(alias, { method: "POST", headers: admin })).headers.get("x-getprio-rate-limit-class"), "aggregate-api");
    assert.equal(calls.length, 5);
  });
});

test("recovery mutations have a stricter independent budget", async () => {
  const app = express();
  app.use("/api", middleware.createRecoveryLimiter({ limit: 30 }));
  app.use("/api", middleware.createRecoveryMutationLimiter({ limit: 2 }));
  app.use("/api", middleware.createAggregateLimiter({ limit: 1 }));
  app.use((_req, res) => res.json({ ok: true }));
  await withServer(app, async (root) => {
    const url = `${root}/api/platform/rate-limit-recovery`;
    assert.equal((await fetch(`${root}/api/public/vendors`)).status, 200);
    assert.equal((await fetch(`${root}/api/public/vendors`)).status, 429);
    assert.equal((await fetch(url, { method: "PUT" })).status, 200);
    assert.equal((await fetch(url, { method: "DELETE" })).status, 200);
    const blocked = await fetch(url, { method: "PUT" });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("x-getprio-rate-limit-class"), "platform-recovery-mutation");
    assert.equal((await fetch(url)).status, 200);
  });
});

test("policy validates bounds and revisions, expires, resets, and fails safe when storage fails", async () => {
  let row = { revision: 0, override_limit: null, expires_at: null, updated_at: null };
  const audits = [];
  const repository = {
    read: async () => row,
    write: async ({ limit, durationMinutes, reason }) => {
      row = { revision: row.revision + 1, override_limit: limit,
        expires_at: limit === null ? null : new Date(Date.now() + durationMinutes * 60000),
        change_reason: reason, updated_at: new Date() };
      return row;
    }
  };
  const service = requireWithMocks("../src/services/platformRateLimitPolicy", {
    "./localRateLimitPolicy": { isLocalDevelopmentProfile: () => false },
    "../config/db": { withTransaction: async (callback) => callback({}) },
    "../repositories/platformRateLimitPolicy": repository,
    "./securityAuditService": { record: async (entry) => audits.push(entry) }
  });
  const input = { expectedRevision: 0, reason: "Temporary testing allowance", actorId: 7, sessionId: 8 };
  for (const invalid of [{ limit: 999, durationMinutes: 10 }, { limit: 5001, durationMinutes: 10 },
    { limit: 2000, durationMinutes: 61 }, { limit: 2000, durationMinutes: 0 }, { limit: "2000", durationMinutes: 10 }]) {
    await assert.rejects(service.change({ ...input, ...invalid }), { code: "INVALID_RATE_LIMIT_POLICY" });
  }
  const updated = await service.change({ ...input, limit: 2000, durationMinutes: 10 });
  assert.equal(updated.effectiveLimit, 2000);
  assert.equal(await service.effectiveLimit(), 2000);
  await assert.rejects(service.change({ ...input, limit: 3000, durationMinutes: 10 }), { code: "POLICY_REVISION_CONFLICT" });
  assert.equal(audits.length, 1);
  row.expires_at = new Date(Date.now() - 1);
  assert.equal(service.asStatus(row).effectiveLimit, 1000);
  assert.equal(await service.effectiveLimit(), 1000);
  const reset = await service.change({ ...input, expectedRevision: 1, reset: true });
  assert.equal(reset.effectiveLimit, 1000);
  assert.equal(reset.revision, 2);
  assert.equal(audits.length, 2);
  repository.read = async () => { throw new Error("database unavailable"); };
  assert.equal(await service.effectiveLimit(), 1000);
});

test("stalled policy reads have one bounded wait, baseline fallback, and recover after the read settles", async () => {
  let finishFirstRead;
  let reads = 0;
  const active = { revision: 1, override_limit: 4000, expires_at: new Date(Date.now() + 60000) };
  const service = requireWithMocks("../src/services/platformRateLimitPolicy", {
    "./localRateLimitPolicy": { isLocalDevelopmentProfile: () => false },
    "../config/db": {},
    "../repositories/platformRateLimitPolicy": { read: () => {
      reads += 1;
      return reads === 1 ? new Promise((resolve) => { finishFirstRead = resolve; }) : Promise.resolve(active);
    } },
    "./securityAuditService": {}
  });
  const waiting = Promise.all(Array.from({ length: 20 }, () => service.effectiveLimit()));
  const values = await Promise.race([
    waiting,
    new Promise((_, reject) => setTimeout(() => reject(new Error("aggregate lookup exceeded deadline")), 1500))
  ]);
  assert.deepEqual(values, Array(20).fill(1000));
  assert.equal(reads, 1, "concurrent requests must share one stalled lookup");
  assert.equal(await service.effectiveLimit(), 1000);
  assert.equal(reads, 1, "timed-out lookup must not flood the pool");
  finishFirstRead(active);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(await service.effectiveLimit(), 1000, "late completion must not populate the cache");
  await new Promise((resolve) => setTimeout(resolve, 2100));
  assert.equal(await service.effectiveLimit(), 4000, "next refresh recovers after the store responds");
  assert.equal(reads, 2);
});

test("late pre-mutation policy read cannot overwrite a committed override", async () => {
  let finishOldRead;
  let row = { revision: 0, override_limit: null, expires_at: null };
  const service = requireWithMocks("../src/services/platformRateLimitPolicy", {
    "./localRateLimitPolicy": { isLocalDevelopmentProfile: () => false },
    "../config/db": { withTransaction: async (callback) => callback({}) },
    "../repositories/platformRateLimitPolicy": {
      read: ({ lock } = {}) => lock ? Promise.resolve(row) : new Promise((resolve) => { finishOldRead = resolve; }),
      write: async ({ limit, durationMinutes }) => {
        row = { revision: 1, override_limit: limit, expires_at: new Date(Date.now() + durationMinutes * 60000) };
        return row;
      }
    },
    "./securityAuditService": { record: async () => {} }
  });
  const pending = service.effectiveLimit();
  await Promise.resolve();
  assert.equal((await service.change({ limit: 3000, durationMinutes: 10, expectedRevision: 0,
    reason: "Temporary test override", actorId: 7, sessionId: 8 })).effectiveLimit, 3000);
  finishOldRead({ revision: 0, override_limit: null, expires_at: null });
  assert.equal(await pending, 3000);
  assert.equal(await service.effectiveLimit(), 3000);
});

test("concurrent policy edits with one expected revision accept exactly one audited change", async () => {
  let row = { revision: 0, override_limit: null, expires_at: null };
  let release = Promise.resolve();
  const audits = [];
  const service = requireWithMocks("../src/services/platformRateLimitPolicy", {
    "./localRateLimitPolicy": { isLocalDevelopmentProfile: () => false },
    "../config/db": { withTransaction: async (callback) => {
      const previous = release;
      let unlock;
      release = new Promise((resolve) => { unlock = resolve; });
      await previous;
      try { return await callback({}); } finally { unlock(); }
    } },
    "../repositories/platformRateLimitPolicy": {
      read: async () => row,
      write: async ({ limit, durationMinutes }) => {
        row = { revision: row.revision + 1, override_limit: limit,
          expires_at: new Date(Date.now() + durationMinutes * 60000) };
        return row;
      }
    },
    "./securityAuditService": { record: async (entry) => audits.push(entry) }
  });
  const request = { limit: 2000, durationMinutes: 10, expectedRevision: 0,
    reason: "Temporary test allowance", actorId: 7, sessionId: 8 };
  const results = await Promise.allSettled([service.change(request), service.change({ ...request, limit: 3000 })]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected"]);
  assert.equal(results[1].reason.code, "POLICY_REVISION_CONFLICT");
  assert.equal(row.revision, 1);
  assert.equal(audits.length, 1);
});

test("validated local previews retain 10,000 baseline and may temporarily raise to 20,000; production cannot", async () => {
  assert.equal(isLocalDevelopmentProfile({ NODE_ENV: "test", LOCAL_API_PROFILE: "core", LOCAL_API_ORIGIN: "http://127.0.0.1:5000/" }), true);
  assert.equal(isLocalDevelopmentProfile({ NODE_ENV: "production", LOCAL_API_PROFILE: "core", LOCAL_API_ORIGIN: "http://127.0.0.1:5000/" }), false);
  assert.equal(isLocalDevelopmentProfile({ NODE_ENV: "test", LOCAL_API_PROFILE: "core", LOCAL_API_ORIGIN: "https://api.getprio.online/" }), false);
  let row = { revision: 0, override_limit: null, expires_at: null };
  const repository = {
    read: async () => row,
    write: async ({ limit, durationMinutes }) => {
      row = { revision: row.revision + 1, override_limit: limit,
        expires_at: new Date(Date.now() + durationMinutes * 60000) };
      return row;
    }
  };
  const db = { withTransaction: async (callback) => callback({}) };
  const audit = { record: async () => {} };
  const mocks = { "../config/db": db, "../repositories/platformRateLimitPolicy": repository,
    "./securityAuditService": audit };
  const local = requireWithMocks("../src/services/platformRateLimitPolicy", {
    ...mocks, "./localRateLimitPolicy": { isLocalDevelopmentProfile: () => true }
  });
  assert.equal(local.BASELINE_LIMIT, 10000);
  assert.equal(local.MAX_LIMIT, 20000);
  assert.equal(await local.effectiveLimit(), 10000);
  const request = { limit: 20000, durationMinutes: 60, expectedRevision: 0,
    reason: "Local test allowance", actorId: 7, sessionId: 8 };
  assert.equal((await local.change(request)).effectiveLimit, 20000);
  await assert.rejects(local.change({ ...request, limit: 20001, expectedRevision: 1 }), { code: "INVALID_RATE_LIMIT_POLICY" });
  const production = requireWithMocks("../src/services/platformRateLimitPolicy", {
    ...mocks, "./localRateLimitPolicy": { isLocalDevelopmentProfile: () => false }
  });
  assert.equal(production.BASELINE_LIMIT, 1000);
  assert.equal(production.MAX_LIMIT, 5000);
  assert.equal(production.asStatus(row).effectiveLimit, 1000);
  await assert.rejects(production.change({ ...request, expectedRevision: 1 }), { code: "INVALID_RATE_LIMIT_POLICY" });
});

test("Platform recovery routes enforce role, verified MFA, idempotency, and no-store", async () => {
  const calls = [];
  const policy = {
    getStatus: async () => { calls.push("read"); return { effectiveLimit: 1000 }; },
    change: async (input) => { calls.push(input); return { effectiveLimit: input.reset ? 1000 : input.limit }; }
  };
  const router = platformRouterForTest(policy);
  const app = express();
  app.use("/api", middleware.createRecoveryLimiter());
  app.use("/api", middleware.createRecoveryMutationLimiter());
  app.use("/api", middleware.createAggregateLimiter({ limit: 100 }));
  app.use(express.json());
  app.use(createCsrfProtection({ allowedOrigins: ["https://platform.getprio.online"], csrfSecret: "recovery-test", authCookieSecure: false }));
  app.use("/api/platform", router);
  app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ code: error.code }));
  await withServer(app, async (root) => {
    const url = `${root}/api/platform/rate-limit-recovery`;
    for (const role of ["customer", "vendor_admin", "platform_release_observer"]) {
      assert.equal((await fetch(url, { headers: { "x-test-role": role, "x-test-mfa": "yes" } })).status, 403);
    }
    assert.equal((await fetch(url, { headers: { "x-test-role": "platform_admin" } })).status, 403);
    assert.equal(calls.length, 0);
    const read = await fetch(url, { headers: { "x-test-role": "platform_admin", "x-test-mfa": "yes" } });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("cache-control"), "no-store");
    const csrfToken = signCsrfToken("7", "recovery-test");
    const protectedHeaders = { "x-test-role": "platform_admin", "x-test-mfa": "yes", "idempotency-key": "test-csrf",
      "content-type": "application/json", origin: "https://platform.getprio.online",
      cookie: `${LOCAL_ACCESS_COOKIE}=local-session; ${CSRF_COOKIE}=${encodeURIComponent(csrfToken)}` };
    const denied = await fetch(url, { method: "PUT", headers: protectedHeaders,
      body: JSON.stringify({ limit: 2000, durationMinutes: 20, expectedRevision: 0, reason: "Temporary testing" }) });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "CSRF_VALIDATION_FAILED");
    assert.equal(calls.length, 1);
    const write = await fetch(url, { method: "PUT", headers: { ...protectedHeaders,
      "idempotency-key": "test-1", "x-csrf-token": csrfToken },
      body: JSON.stringify({ limit: 2000, durationMinutes: 20, expectedRevision: 0, reason: "Temporary testing" }) });
    assert.equal(write.status, 200);
    assert.equal(calls.at(-1).limit, 2000);
    const reset = await fetch(url, { method: "DELETE", headers: { "x-test-role": "platform_admin", "x-test-mfa": "yes",
      "idempotency-key": "test-2", "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: 1, reason: "Testing finished" }) });
    assert.equal(reset.status, 200);
    assert.equal(calls.at(-1).reset, true);
  });
});

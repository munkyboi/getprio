"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const defaultRouter = require("../src/routes/developerApiRoutes");
const queues = require("../src/repositories/developerQueues");
async function run(router, action) {
  const app = express();
  app.use(express.json());
  app.use("/v1", router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ code: err.code }));
  const server = await new Promise((resolve) => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
  try { await action(server.address().port); } finally { await new Promise((resolve) => server.close(resolve)); }
}
function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: encoded ? { "content-type": "application/json", "content-length": Buffer.byteLength(encoded) } : {} }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject); req.end(encoded);
  });
}
test("default router continues requiring an API key", async () => {
  await run(defaultRouter, async (port) => { assert.equal(await request(port, "GET", "/v1/profiles"), 401); });
});
test("injected authentication is used on protected routes and scopes still apply", async () => {
  let calls = 0;
  const old = queues.listProfiles;
  queues.listProfiles = async () => [];
  try {
    const router = defaultRouter.createDeveloperApiRouter({ effects: "disabled", authenticate: (req, _res, next) => { calls++; req.apiKey = { projectId: "p", environment: "sandbox", scopes: ["profiles:read"], profileAccess: "all", profileSlugs: [] }; next(); } });
    await run(router, async (port) => {
      assert.equal(await request(port, "GET", "/v1/profiles"), 200);
      assert.equal(await request(port, "POST", "/v1/profiles"), 403);
      assert.equal(calls, 2);
    });
  } finally { queues.listProfiles = old; }
});
test("factory refuses missing authentication implementation", () => {
  assert.throws(() => defaultRouter.createDeveloperApiRouter({ authenticate: null }), /required/);
});

test("factory requires an explicit side-effect policy", () => {
  assert.throws(() => defaultRouter.createDeveloperApiRouter(), /side-effect policy/);
  assert.throws(() => defaultRouter.createDeveloperApiRouter({ effects: "unknown" }), /side-effect policy/);
});

test("disabled effects omit outbox, pushes and near-turn claims during ticket mutations", async () => {
  const db = require("../src/config/db");
  const ops = require("../src/repositories/developerApiOperations");
  const hooks = require("../src/services/developerWebhookService");
  const push = require("../src/services/pushNotificationService");
  const originals = [];
  const set = (o, k, v) => { originals.push([o, k, o[k]]); o[k] = v; };
  const calls = [];
  set(queues, "findProfile", async () => ({ id: "p", slug: "harbor", displayName: "Harbor" }));
  set(queues, "findFirstQueue", async () => ({ id: "q", slug: "main", notificationThreshold: 2 }));
  set(queues, "callNextTicket", async () => ({ id: "t", status: "called", linkedUserId: "u", event: { id: "e", type: "ticket.called" } }));
  set(queues, "issueTicket", async () => ({ id: "i", status: "waiting", invitationUserId: "u", event: { id: "i", type: "ticket.issued" } }));
  set(queues, "findQueue", async () => ({ id: "q", slug: "main", sessionState: "closed", intakeEnabled: false }));
  set(queues, "updateQueue", async () => ({ id: "q", slug: "main", sessionState: "open", resourceVersion: 2 }));
  set(queues, "claimNearTurnTickets", async () => { calls.push("claim"); return []; });
  set(queues, "listWaitingLinkedTickets", async () => { calls.push("waiting"); return []; });
  set(db, "withTransaction", async (fn) => fn({}));
  set(ops, "claim", async () => ({ state: "claimed", recordId: "o" }));
  set(ops, "complete", async () => {});
  set(hooks, "enqueueDeveloperTicketEvent", async () => { calls.push("ticket hook"); });
  set(hooks, "enqueueDeveloperQueueEvent", async () => { calls.push("queue hook"); });
  set(push, "sendUserNotification", async () => { calls.push("push"); });
  set(push, "sendUserSignal", async () => { calls.push("signal"); });
  try {
    const router = defaultRouter.createSandboxDeveloperApiRouter({ authenticate: (req, _res, next) => { req.apiKey = { id: "k", projectId: "p", environment: "sandbox", scopes: ["queues:write"], profileAccess: "all", profileSlugs: [] }; next(); } });
    await run(router, async (port) => { assert.equal(await request(port, "POST", "/v1/queues/harbor/call-next"), 200);
      assert.equal(await request(port, "POST", "/v1/queues/harbor/tickets", { recipient_email: "fixture@example.invalid" }), 201);
      assert.equal(await request(port, "PATCH", "/v1/profiles/harbor/queues/main", { session_state: "open" }), 200); });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, []);
  } finally { for (const [o, k, value] of originals.reverse()) o[k] = value; }
});

test("sandbox factory rejects missing authentication or effect overrides", () => {
  assert.throws(() => defaultRouter.createSandboxDeveloperApiRouter(), /authentication/);
  assert.throws(() => defaultRouter.createSandboxDeveloperApiRouter({ authenticate: () => {}, effects: "enabled" }), /authentication/);
});

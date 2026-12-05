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
function request(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject); req.end();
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
    const router = defaultRouter.createDeveloperApiRouter({ authenticate: (req, _res, next) => { calls++; req.apiKey = { projectId: "p", environment: "sandbox", scopes: ["profiles:read"], profileAccess: "all", profileSlugs: [] }; next(); } });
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

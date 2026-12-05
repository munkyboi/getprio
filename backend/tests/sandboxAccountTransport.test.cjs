"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const http = require("node:http"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const { createSandboxAccountHandler, createSandboxAccountClient } = require("../src/services/sandboxAccountTransport");
const token = "a".repeat(48), identity = { projectId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", userId: "7" };
async function harness(resolve, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-acct-test-")); const socket = path.join(dir, "socket");
  const server = http.createServer(createSandboxAccountHandler({ token, resolve, ...options }));
  await new Promise((done) => server.listen(socket, done));
  return { socket, close: async () => { await new Promise((done) => server.close(done)); fs.rmdirSync(dir); } };
}
function raw(socket, auth, body) { return new Promise((done, fail) => { const req = http.request({ socketPath: socket, path: "/resolve", method: "POST", headers: { authorization: auth } }, res => { let data = ""; res.on("data", c => { data += c; }); res.on("end", () => done({ status: res.statusCode, data })); }); req.on("error", fail); req.end(body); }); }
test("private transport resolves only opaque identity and handles missing accounts", async () => {
  const h = await harness(async value => value === "sb_12345678" ? identity : null);
  try { const lookup = createSandboxAccountClient({ token, socketPath: h.socket }); assert.deepEqual(await lookup("sb_12345678"), identity); assert.equal(await lookup("sb_87654321"), null); await assert.rejects(lookup("malformed")); }
  finally { await h.close(); }
});
test("requires token and rejects extra input or authority output", async () => {
  const h = await harness(async () => ({ ...identity, secret: "private" }));
  try { assert.equal((await raw(h.socket, "Bearer bad", "{}" )).status, 401); assert.equal((await raw(h.socket, `Bearer ${token}`, JSON.stringify({ identifier: "sb_12345678", extra: 1 }))).status, 400); await assert.rejects(createSandboxAccountClient({ token, socketPath: h.socket })("sb_12345678"), /unavailable/); }
  finally { await h.close(); }
});
test("retains a saturated slot until a timed-out lookup actually settles", async () => {
  let finish; const pending = new Promise(resolve => { finish = resolve; }); const h = await harness(() => pending, { maxConcurrent: 1, timeoutMs: 40 });
  try { const first = raw(h.socket, `Bearer ${token}`, JSON.stringify({ identifier: "sb_12345678" })); assert.equal((await first).status, 503); assert.equal((await raw(h.socket, `Bearer ${token}`, JSON.stringify({ identifier: "sb_12345678" }))).status, 503); finish(identity); }
  finally { finish(identity); await h.close(); }
});
test("sanitizes authority errors and refuses unsafe configuration", async () => {
  assert.throws(() => createSandboxAccountClient({ token: "weak", socketPath: "/tmp/a" }));
  const h = await harness(async () => { throw Error("private-value"); });
  try { const response = await raw(h.socket, `Bearer ${token}`, JSON.stringify({ identifier: "sb_12345678" })); assert.equal(response.status, 503); assert.doesNotMatch(response.data, /private-value/); }
  finally { await h.close(); }
});

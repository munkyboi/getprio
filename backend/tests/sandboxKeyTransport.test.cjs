"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { createSandboxKeyHandler, createSandboxKeyClient, createSandboxKeyHasher } = require("../src/services/sandboxKeyTransport");
const token = "T".repeat(43);
const hash = "a".repeat(64);
const rawKey = "gpk_sbx_" + "a".repeat(43);
const hashKey = async (received) => { assert.equal(received, rawKey); return hash; };
const key = { id: "1", projectId: "2", createdByUserId: "3", environment: "sandbox", scopes: ["read"], profileAccess: "all", profileSlugs: [] };
async function fixture(t, handler) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sbx-key-"));
  const socketPath = path.join(dir, "s.sock");
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await fs.rm(dir, { recursive: true }); });
  return socketPath;
}
test("private socket lookup rechecks authority on every request and returns revocation", async (t) => {
  let active = true;
  let calls = 0;
  const socketPath = await fixture(t, createSandboxKeyHandler({ token, hashKey, authorize: async (received) => { assert.equal(received, hash); calls++; return active ? key : null; } }));
  const client = createSandboxKeyClient({ token, socketPath });
  assert.deepEqual(await client(rawKey), key);
  active = false;
  assert.equal(await client(rawKey), null);
  assert.equal(calls, 2);
});
test("wrong token fails without consulting authority", async (t) => {
  let calls = 0;
  const socketPath = await fixture(t, createSandboxKeyHandler({ token, hashKey, authorize: async () => { calls++; return key; } }));
  await assert.rejects(createSandboxKeyClient({ token: "X".repeat(43), socketPath })(rawKey), /unavailable/);
  assert.equal(calls, 0);
});
test("rejects malformed and live keys and secret-bearing authorization response", async (t) => {
  const socketPath = await fixture(t, createSandboxKeyHandler({ token, hashKey, authorize: async () => ({ ...key, secret_hash: hash }) }));
  const client = createSandboxKeyClient({ token, socketPath });
  await assert.rejects(client("raw-key"), /unavailable/);
  await assert.rejects(client("gpk_live_" + "a".repeat(43)), /unavailable/);
  await assert.rejects(client(rawKey), /unavailable/);
});
test("query failure is generic and client fails closed", async (t) => {
  const socketPath = await fixture(t, createSandboxKeyHandler({ token, hashKey, authorize: async () => { throw new Error(`sensitive ${hash}`); } }));
  await assert.rejects(createSandboxKeyClient({ token, socketPath })(rawKey), (error) => !error.message.includes(hash));
});
test("timeout retains capacity until the stuck query actually finishes", async (t) => {
  let release;
  let calls = 0;
  const socketPath = await fixture(t, createSandboxKeyHandler({ token, hashKey, timeoutMs: 30, maxConcurrent: 1, authorize: async () => { calls++; await new Promise((resolve) => { release = resolve; }); return key; } }));
  const client = createSandboxKeyClient({ token, socketPath, timeoutMs: 300 });
  await assert.rejects(client(rawKey), /unavailable/);
  await assert.rejects(client(rawKey), /unavailable/);
  assert.equal(calls, 1);
  release();
});
test("rejects insecure or malformed configuration", () => {
  assert.throws(() => createSandboxKeyHandler({ token: "short", hashKey, authorize: () => null }));
  assert.throws(() => createSandboxKeyClient({ token, socketPath: "relative" }));
});

test("hashing failure fails closed without leaking the presented key", async (t) => {
  let calls = 0;
  const socketPath = await fixture(t, createSandboxKeyHandler({ token, hashKey: async () => { throw new Error(rawKey); }, authorize: async () => { calls++; return key; } }));
  await assert.rejects(createSandboxKeyClient({ token, socketPath })(rawKey), (error) => !error.message.includes(rawKey));
  assert.equal(calls, 0);
});

test("async hash matches existing scrypt output and rejects saturated work", async () => {
  const pepper = "synthetic-test-pepper";
  const hasher = createSandboxKeyHasher({ pepper, maxConcurrent: 1 });
  const first = hasher(rawKey);
  await assert.rejects(hasher(rawKey), /unavailable/);
  assert.equal(await first, crypto.scryptSync(rawKey, pepper, 32).toString("hex"));
  assert.equal(await hasher(rawKey), crypto.scryptSync(rawKey, pepper, 32).toString("hex"));
});
test("a stalled hash times out while preserving the concurrency bound", async (t) => {
  let release;
  let calls = 0;
  const socketPath = await fixture(t, createSandboxKeyHandler({ token, timeoutMs: 30, maxConcurrent: 1,
    hashKey: async () => { calls++; await new Promise((resolve) => { release = resolve; }); return hash; },
    authorize: async () => key }));
  const client = createSandboxKeyClient({ token, socketPath, timeoutMs: 300 });
  await assert.rejects(client(rawKey), /unavailable/);
  await assert.rejects(client(rawKey), /unavailable/);
  assert.equal(calls, 1);
  release();
});

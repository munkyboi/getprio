"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { startSandboxKeyListener } = require("../src/services/sandboxKeyListener");
const { createSandboxKeyHandler, createSandboxKeyClient } = require("../src/services/sandboxKeyTransport");
const token = "T".repeat(43);
const raw = "gpk_sbx_" + "a".repeat(43);
const result = { id: "1", projectId: "2", createdByUserId: "3", environment: "sandbox", scopes: [], profileAccess: "all", profileSlugs: [] };
async function fixture(t) {
  const root = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(root, "sandbox-listener-"));
  await fs.chmod(dir, 0o710);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
function handler() { return createSandboxKeyHandler({ token, hashKey: async () => "a".repeat(64), authorize: async () => result }); }
test("starts only a private Unix socket with configured limits and permissions", async (t) => {
  const directory = await fixture(t);
  const { server, socketPath } = await startSandboxKeyListener({ directory, groupId: process.getgid(), handler: handler() });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const stat = await fs.lstat(socketPath);
  assert.equal(stat.isSocket(), true);
  assert.equal(stat.mode & 0o7777, 0o660);
  assert.equal(stat.gid, process.getgid());
  assert.equal(server.maxConnections, 32);
  assert.deepEqual(await createSandboxKeyClient({ socketPath, token })(raw), result);
});
test("refuses to remove or replace an existing file", async (t) => {
  const directory = await fixture(t);
  const socketPath = path.join(directory, "sandbox-key.sock");
  await fs.writeFile(socketPath, "preserve");
  await assert.rejects(startSandboxKeyListener({ directory, groupId: process.getgid(), handler: handler() }), /safely/);
  assert.equal(await fs.readFile(socketPath, "utf8"), "preserve");
});
test("rejects writable directory, symlinks, wrong group and invalid limits", async (t) => {
  const directory = await fixture(t);
  await fs.chmod(directory, 0o770);
  await assert.rejects(startSandboxKeyListener({ directory, groupId: process.getgid(), handler: handler() }));
  await fs.chmod(directory, 0o710);
  await assert.rejects(startSandboxKeyListener({ directory, groupId: process.getgid() + 10000, handler: handler() }));
  await assert.rejects(startSandboxKeyListener({ directory, groupId: process.getgid(), handler: handler(), maxConnections: 129 }));
  const link = directory + "-link";
  await fs.symlink(directory, link);
  t.after(() => fs.unlink(link));
  await assert.rejects(startSandboxKeyListener({ directory: link, groupId: process.getgid(), handler: handler() }));
});
test("refuses writable non-sticky parent", async (t) => {
  const parent = await fixture(t);
  await fs.chmod(parent, 0o770);
  const directory = path.join(parent, "child");
  await fs.mkdir(directory, { mode: 0o710 });
  await assert.rejects(startSandboxKeyListener({ directory, groupId: process.getgid(), handler: handler() }));
});

test("closes incomplete trickled headers by an absolute deadline", async (t) => {
  const directory = await fixture(t);
  const { server, socketPath } = await startSandboxKeyListener({ directory, groupId: process.getgid(), handler: handler(), timeoutMs: 100, maxConnections: 1 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const socket = net.createConnection(socketPath);
  let unexpectedError;
  socket.on("error", (error) => { if (error.code !== "EPIPE") unexpectedError = error; });
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write("POST /authorize HTTP/1.1\r\n");
  const closed = new Promise((resolve) => socket.once("close", resolve));
  const trickle = setInterval(() => { if (!socket.destroyed) socket.write("x"); }, 20);
  socket.once("close", () => clearInterval(trickle));
  const didClose = await Promise.race([closed.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 700))]);
  clearInterval(trickle);
  socket.destroy();
  assert.equal(didClose, true);
  assert.equal(unexpectedError, undefined);
  // A normal request can use the released connection slot.
  assert.deepEqual(await createSandboxKeyClient({ socketPath, token })(raw), result);
});

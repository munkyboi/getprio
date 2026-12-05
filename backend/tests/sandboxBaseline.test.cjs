"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { loadSandboxBaseline } = require("../src/services/sandboxBaseline");
const release = "a".repeat(40);
const stat = (kind) => ({ uid: 0, mode: 0o755, nlink: 1, size: 200, dev: 1, ino: 2, isDirectory: () => kind === "dir", isFile: () => kind === "file", isSymbolicLink: () => false });
function fixture(changes = {}) {
  const now = Date.now(); const baseline = { version: 1, release, issuedAt: now - 1000, expiresAt: now + 60000, clusterId: "11", databaseId: "22", roleId: "33", productionClusterId: "11", productionDatabaseId: "44", ...changes };
  const originals = {};
  const replace = (name, fn) => { originals[name] = fs[name]; fs[name] = fn; };
  replace("lstatSync", (path) => stat(path.endsWith(".json") ? "file" : "dir"));
  replace("openSync", () => 3); replace("fstatSync", () => stat("file")); replace("readFileSync", () => JSON.stringify(baseline)); replace("closeSync", () => {});
  return () => { for (const [name, fn] of Object.entries(originals)) fs[name] = fn; };
}
test("accepts protected fresh identity for the requested release", () => { const restore = fixture(); try { assert.equal(loadSandboxBaseline(release).databaseId, "22"); } finally { restore(); } });
test("rejects stale, production-equivalent, extra and malformed baseline", () => {
  for (const changes of [{ expiresAt: Date.now() - 1 }, { productionDatabaseId: "22" }, { extra: true }, { roleId: "x" }]) { const restore = fixture(changes); try { assert.throws(() => loadSandboxBaseline(release), /verification failed/); } finally { restore(); } }
});
test("rejects writable, symlinked or replaced file", () => {
  for (const mutate of [s => { s.mode = 0o777; }, s => { s.isSymbolicLink = () => true; }, s => { s.ino = 99; }]) {
    const restore = fixture(); try { const original = fs.fstatSync; fs.fstatSync = () => { const s = original(); mutate(s); return s; }; assert.throws(() => loadSandboxBaseline(release)); } finally { restore(); }
  }
});

test("descriptor close failure cannot return a baseline", () => { const restore = fixture(); try { fs.closeSync = () => { throw Error("private"); }; assert.throws(() => loadSandboxBaseline(release), { message: "Sandbox baseline verification failed." }); } finally { restore(); } });

test("rejects duplicate JSON fields", () => { const restore = fixture(); try { const original = fs.readFileSync; fs.readFileSync = (...args) => original(...args).replace("{", "{\"version\":1,"); assert.throws(() => loadSandboxBaseline(release), /verification failed/); } finally { restore(); } });

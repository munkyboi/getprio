"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const fs = require("node:fs");
let issuedAt;
const basePath = require.resolve("../src/services/sandboxBaseline");
require.cache[basePath] = { id: basePath, filename: basePath, loaded: true, exports: { loadSandboxBaseline: () => ({ productionClusterId: "11", productionDatabaseId: "22", issuedAt, expiresAt: Date.now() + 120000 }) } };
const { loadSandboxAccountBaseline, verifySandboxAccountConnection } = require("../src/services/sandboxAccountBaseline");
const { loadSandboxKeyBaseline, verifySandboxKeyConnection } = require("../src/services/sandboxKeyAuthorityBaseline");
const release = "a".repeat(40);
function fixture(changes = {}) {
  const now = Date.now(); issuedAt = now - 1000;
  const value = { version: 1, release, roleId: "33", issuedAt, expiresAt: now + 60000, ...changes };
  const stat = () => ({ uid: 0, mode: 0o600, nlink: 1, size: 100, dev: 1, ino: 2, mtimeMs: 1, ctimeMs: 1, isFile: () => true, isSymbolicLink: () => false });
  const old = {}; for (const [name, fn] of Object.entries({ lstatSync: stat, fstatSync: stat, openSync: () => 9, readFileSync: () => JSON.stringify(value), closeSync: () => {} })) { old[name] = fs[name]; fs[name] = fn; }
  return () => { for (const [name, fn] of Object.entries(old)) fs[name] = fn; };
}
test("protected role evidence binds every checked connection to authority database and role", async () => {
  const restore = fixture(); try { const baseline = loadSandboxAccountBaseline(release); const client = { query: async () => ({ rows: [{ cluster_id: "11", database_id: "22", role_id: "33", replica: false, same_login: true }] }) }; assert.equal(await verifySandboxAccountConnection(client, baseline), true); await assert.rejects(verifySandboxAccountConnection(client, { ...baseline })); client.query = async () => ({ rows: [{ cluster_id: "11", database_id: "22", role_id: "34", replica: false, same_login: true }] }); await assert.rejects(verifySandboxAccountConnection(client, baseline)); } finally { restore(); }
});
test("key authority uses a distinct role file and cannot accept an account baseline", async () => {
  const restore = fixture(); try {
    const original = fs.lstatSync; let path;
    fs.lstatSync = (value) => { path = value; return original(value); };
    const account = loadSandboxAccountBaseline(release);
    const key = loadSandboxKeyBaseline(release);
    assert.equal(path, "/etc/getprio/sandbox-key-authority/role.json");
    const client = { query: async () => ({ rows: [{ cluster_id: "11", database_id: "22", role_id: "33", replica: false, same_login: true }] }) };
    assert.equal(await verifySandboxKeyConnection(client, key), true);
    await assert.rejects(verifySandboxKeyConnection(client, account));
    client.query = async () => ({ rows: [{ cluster_id: "11", database_id: "22", role_id: "33", replica: false, same_login: false }] });
    await assert.rejects(verifySandboxKeyConnection(client, key));
  } finally { restore(); }
});
test("rejects stale, malformed or extra role evidence", () => {
  for (const changes of [{ expiresAt: Date.now() - 1 }, { roleId: "x" }, { extra: true }, { release: "b".repeat(40) }]) { const restore = fixture(changes); try { assert.throws(() => loadSandboxAccountBaseline(release), /unavailable/); } finally { restore(); } }
});
test("rejects replaced or writable role file and close failures", () => {
  for (const mutate of [s => { s.ino = 3; }, s => { s.mode = 0o622; }, s => { s.uid = 1; }]) { const restore = fixture(); try { const original = fs.fstatSync; fs.fstatSync = () => { const value = original(); mutate(value); return value; }; assert.throws(() => loadSandboxAccountBaseline(release)); } finally { restore(); } }
  const restore = fixture(); try { fs.closeSync = () => { throw Error("private"); }; assert.throws(() => loadSandboxAccountBaseline(release), /unavailable/); } finally { restore(); }
});
test("fails if role evidence expires during the identity query", async () => {
  const restore = fixture(); const now = Date.now; try { const baseline = loadSandboxAccountBaseline(release); await assert.rejects(verifySandboxAccountConnection({ query: async () => { Date.now = () => baseline.expiresAt; return { rows: [{ cluster_id: "11", database_id: "22", role_id: "33", replica: false, same_login: true }] }; } }, baseline)); } finally { Date.now = now; restore(); }
});

test("rejects a role file rewritten during the read", () => {
  const restore = fixture(); try { let calls = 0; const original = fs.fstatSync; fs.fstatSync = () => { const value = original(); if (++calls === 2) value.ctimeMs++; return value; }; assert.throws(() => loadSandboxAccountBaseline(release), /unavailable/); } finally { restore(); }
});

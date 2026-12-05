"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const fs = require("node:fs"); const path = require("node:path");
const { publishFixture, BASE } = require("../sandbox-baseline-publisher.cjs");
function fixture(t) {
  fs.mkdirSync(BASE, { mode: 0o700 }); const dir = fs.mkdtempSync(path.join(BASE, "fixture-")); fs.writeFileSync(path.join(dir, ".fixture"), "sandbox-baseline-fixture-v1", { mode: 0o600 });
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmdirSync(BASE); }); return dir;
}
test("publishes canonical fixture and updates only its expected prior content", (t) => {
  const directory = fixture(t); const first = publishFixture({ directory, raw: '{"version":1}', previousDigest: null });
  assert.equal(fs.readFileSync(path.join(directory, "baseline.json"), "utf8"), '{"version":1}');
  assert.throws(() => publishFixture({ directory, raw: '{"version":2}', previousDigest: null }));
  publishFixture({ directory, raw: '{"version":2}', previousDigest: first }); assert.equal(fs.readFileSync(path.join(directory, "baseline.json"), "utf8"), '{"version":2}');
});
test("rejects outside paths, ambiguous JSON and held lock", (t) => {
  const directory = fixture(t); assert.throws(() => publishFixture({ directory: "/tmp", raw: '{}', previousDigest: null }));
  assert.throws(() => publishFixture({ directory, raw: '{"version":1,"version":2}', previousDigest: null }));
  fs.writeFileSync(path.join(directory, ".publish.lock"), "held", { mode: 0o600 }); assert.throws(() => publishFixture({ directory, raw: '{}', previousDigest: null }));
  assert.equal(fs.readFileSync(path.join(directory, ".publish.lock"), "utf8"), "held");
});

test("retains a replaced lock and reports failure", (t) => {
  const directory = fixture(t); const lock = path.join(directory, ".publish.lock"); const original = fs.renameSync;
  fs.renameSync = (...args) => { fs.unlinkSync(lock); fs.writeFileSync(lock, "replacement", { mode: 0o600 }); return original(...args); };
  try { assert.throws(() => publishFixture({ directory, raw: '{}', previousDigest: null })); assert.equal(fs.readFileSync(lock, "utf8"), "replacement"); }
  finally { fs.renameSync = original; }
});

test("directory sync failure is reported after publication", (t) => {
  const directory = fixture(t); const original = fs.fsyncSync; let count = 0;
  fs.fsyncSync = (fd) => { if (++count === 2) throw Error("failure"); return original(fd); };
  try { assert.throws(() => publishFixture({ directory, raw: '{}', previousDigest: null })); assert.equal(fs.readFileSync(path.join(directory, "baseline.json"), "utf8"), '{}'); }
  finally { fs.fsyncSync = original; }
});

test("detects substituted temp bytes during rename without claiming success", (t) => {
  const directory = fixture(t); const original = fs.renameSync;
  fs.renameSync = (from, to) => { if (path.basename(from).startsWith('.baseline-') && to.endsWith('/baseline.json')) { fs.unlinkSync(from); fs.writeFileSync(from, '{"evil":true}', { mode: 0o600 }); } return original(from, to); };
  try { assert.throws(() => publishFixture({ directory, raw: '{}', previousDigest: null })); assert.equal(fs.existsSync(path.join(directory, "baseline.json")), false); const quarantine = fs.readdirSync(directory).find((name) => name.startsWith('.quarantine-')); assert.ok(quarantine); assert.equal(fs.readFileSync(path.join(directory, quarantine), "utf8"), '{"evil":true}'); }
  finally { fs.renameSync = original; }
});

test("restores prior fixture baseline after detected substitution", (t) => {
  const directory = fixture(t); const original = fs.renameSync;
  const digest = publishFixture({ directory, raw: '{"old":true}', previousDigest: null });
  fs.renameSync = (from, to) => { if (path.basename(from).startsWith('.baseline-') && to.endsWith('/baseline.json')) { fs.unlinkSync(from); fs.writeFileSync(from, '{"evil":true}', { mode: 0o600 }); } return original(from, to); };
  try { assert.throws(() => publishFixture({ directory, raw: '{"new":true}', previousDigest: digest })); assert.equal(fs.readFileSync(path.join(directory, "baseline.json"), "utf8"), '{"old":true}'); assert.ok(fs.readdirSync(directory).some((name) => name.startsWith('.quarantine-'))); }
  finally { fs.renameSync = original; }
});

test("backup directory sync failure preserves existing baseline", (t) => {
  const directory = fixture(t); const digest = publishFixture({ directory, raw: '{"old":true}', previousDigest: null });
  const original = fs.fsyncSync; let count = 0; fs.fsyncSync = (fd) => { if (++count === 2) throw Error("failure"); return original(fd); };
  try { assert.throws(() => publishFixture({ directory, raw: '{"new":true}', previousDigest: digest })); assert.equal(fs.readFileSync(path.join(directory, "baseline.json"), "utf8"), '{"old":true}'); assert.ok(fs.readdirSync(directory).some((name) => name.startsWith('.backup-'))); }
  finally { fs.fsyncSync = original; }
});
test("restoration sync failure reports uncertainty without deleting restored bytes", (t) => {
  const directory = fixture(t); const digest = publishFixture({ directory, raw: '{"old":true}', previousDigest: null });
  const oldRename = fs.renameSync, oldSync = fs.fsyncSync; let count = 0;
  fs.renameSync = (from, to) => { if (path.basename(from).startsWith('.baseline-') && to.endsWith('/baseline.json')) { fs.unlinkSync(from); fs.writeFileSync(from, '{"evil":true}', { mode: 0o600 }); } return oldRename(from, to); };
  fs.fsyncSync = (fd) => { if (++count === 4) throw Error("failure"); return oldSync(fd); };
  try { assert.throws(() => publishFixture({ directory, raw: '{"new":true}', previousDigest: digest })); assert.equal(count, 4); assert.equal(fs.readFileSync(path.join(directory, "baseline.json"), "utf8"), '{"old":true}'); }
  finally { fs.renameSync = oldRename; fs.fsyncSync = oldSync; }
});

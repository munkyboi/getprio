"use strict";
// Fixture-only publication exercise. Never an operator or production publisher.
const fs = require("node:fs"); const path = require("node:path"); const crypto = require("node:crypto");
const BASE = path.resolve(__dirname, "../.sandbox-baseline-fixtures");
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
function fixtureDirectory(directory) {
  if (typeof process.getuid !== "function" || process.getuid() === 0 || typeof directory !== "string" || path.dirname(path.resolve(directory)) !== BASE || !path.basename(directory).startsWith("fixture-")) throw new Error();
  for (const item of [BASE, directory]) {
    const stat = fs.lstatSync(item);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error();
  }
  if (fs.readFileSync(path.join(directory, ".fixture"), "utf8") !== "sandbox-baseline-fixture-v1") throw new Error();
}
function syncDirectory(directory) {
  const expected = fs.lstatSync(directory);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isDirectory() || opened.dev !== expected.dev || opened.ino !== expected.ino) throw new Error();
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
function publishFixture({ directory, raw, previousDigest }) {
  let lock; let lockPath; let lockIdentity; let tempPath; let tempIdentity; let backupPath; let backupIdentity; let result; let failed = false;
  try {
    fixtureDirectory(directory);
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 4096 || JSON.stringify(JSON.parse(raw)) !== raw ||
        (previousDigest !== null && (typeof previousDigest !== "string" || !/^[a-f0-9]{64}$/.test(previousDigest)))) throw new Error();
    const dest = path.join(directory, "baseline.json"); lockPath = path.join(directory, ".publish.lock");
    lock = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    lockIdentity = fs.fstatSync(lock);
    const previous = () => {
      try {
        const st = fs.lstatSync(dest);
        if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0 || st.nlink !== 1) throw new Error();
        return hash(fs.readFileSync(dest));
      } catch (error) { if (error.code === "ENOENT") return null; throw error; }
    };
    if (previous() !== previousDigest) throw new Error();
    if (previousDigest !== null) {
      const old = fs.readFileSync(dest);
      if (hash(old) !== previousDigest) throw new Error();
      backupPath = path.join(directory, `.backup-${crypto.randomBytes(16).toString("hex")}`);
      const backup = fs.openSync(backupPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      try { backupIdentity = fs.fstatSync(backup); fs.writeFileSync(backup, old); fs.fsyncSync(backup); } finally { fs.closeSync(backup); }
      syncDirectory(directory);
    }
    tempPath = path.join(directory, `.baseline-${crypto.randomBytes(16).toString("hex")}`);
    const fd = fs.openSync(tempPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try { tempIdentity = fs.fstatSync(fd); fs.writeFileSync(fd, raw); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const verifyPublishedBytes = (file) => {
      const handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const actual = fs.fstatSync(handle);
        if (!actual.isFile() || actual.dev !== tempIdentity.dev || actual.ino !== tempIdentity.ino || hash(fs.readFileSync(handle)) !== hash(raw)) throw new Error();
      } finally { fs.closeSync(handle); }
    };
    fixtureDirectory(directory);
    if (previous() !== previousDigest) throw new Error();
    verifyPublishedBytes(tempPath);
    fs.renameSync(tempPath, dest); tempPath = undefined;
    try { verifyPublishedBytes(dest); } catch {
      // Fixture-only quarantine: retain suspect bytes for reconciliation.
      const quarantine = path.join(directory, `.quarantine-${crypto.randomBytes(16).toString("hex")}`);
      fs.renameSync(dest, quarantine);
      if (backupPath) {
        const old = fs.lstatSync(backupPath);
        if (!backupIdentity || old.dev !== backupIdentity.dev || old.ino !== backupIdentity.ino || hash(fs.readFileSync(backupPath)) !== previousDigest) throw new Error();
        fs.renameSync(backupPath, dest); backupPath = undefined;
        if (previous() !== previousDigest) throw new Error();
      }
      syncDirectory(directory);
      throw new Error();
    }
    syncDirectory(directory);
    result = hash(raw);
  } catch {
    failed = true;
  } finally {
    const unlinkOwned = (name, identity) => {
      const current = fs.lstatSync(name);
      if (!identity || current.dev !== identity.dev || current.ino !== identity.ino || !current.isFile() || current.isSymbolicLink()) throw new Error();
      fs.unlinkSync(name);
    };
    if (tempPath) { try { unlinkOwned(tempPath, tempIdentity); } catch { failed = true; } }
    if (backupPath && !failed) { try { unlinkOwned(backupPath, backupIdentity); } catch { failed = true; } }
    if (lock !== undefined) {
      try { fs.closeSync(lock); } catch { failed = true; }
      try { unlinkOwned(lockPath, lockIdentity); } catch { failed = true; }
    }
  }
  if (failed) throw new Error("Sandbox baseline fixture publication failed.");
  return result;
}
module.exports = { publishFixture, BASE };

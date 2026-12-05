"use strict";
const fs = require("node:fs");

// Fixed operator-owned path. This loader does not establish that the operator's
// measurements were correct, or that later pool connections cannot drift.
const BASELINE = "/etc/getprio/sandbox-isolation-baseline.json";
const DIRECTORIES = ["/", "/etc", "/etc/getprio"];
const FIELDS = ["version", "release", "issuedAt", "expiresAt", "clusterId", "databaseId", "roleId", "productionClusterId", "productionDatabaseId"];
const DECIMAL = /^[1-9][0-9]*$/;
function owned(stat, directory) {
  return stat && stat.uid === 0 && (stat.mode & 0o022) === 0 && !stat.isSymbolicLink() &&
    (directory ? stat.isDirectory() : stat.isFile());
}
function loadSandboxBaseline(release) {
  let fd; let verified; let failed = false;
  try {
    if (typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release) || !fs.constants.O_NOFOLLOW) throw new Error();
    for (const directory of DIRECTORIES) if (!owned(fs.lstatSync(directory), true)) throw new Error();
    const before = fs.lstatSync(BASELINE);
    if (!owned(before, false) || before.nlink !== 1 || before.size < 2 || before.size > 4096) throw new Error();
    fd = fs.openSync(BASELINE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    if (!owned(opened, false) || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error();
    const raw = fs.readFileSync(fd, "utf8");
    const baseline = JSON.parse(raw);
    if (raw !== JSON.stringify(baseline)) throw new Error();
    if (!baseline || typeof baseline !== "object" || Array.isArray(baseline) || Object.keys(baseline).length !== FIELDS.length ||
        FIELDS.some((field) => !Object.prototype.hasOwnProperty.call(baseline, field)) || baseline.version !== 1 || baseline.release !== release ||
        ![baseline.clusterId, baseline.databaseId, baseline.roleId, baseline.productionClusterId, baseline.productionDatabaseId].every((value) => typeof value === "string" && DECIMAL.test(value)) ||
        (baseline.clusterId === baseline.productionClusterId && baseline.databaseId === baseline.productionDatabaseId)) throw new Error();
    const now = Date.now();
    if (!Number.isSafeInteger(baseline.issuedAt) || !Number.isSafeInteger(baseline.expiresAt) || baseline.issuedAt > now ||
        baseline.expiresAt <= now || baseline.expiresAt <= baseline.issuedAt || baseline.expiresAt - baseline.issuedAt > 15 * 60 * 1000) throw new Error();
    verified = Object.freeze(baseline);
  } catch {
    failed = true;
  }
  if (fd !== undefined) { try { fs.closeSync(fd); } catch { failed = true; } }
  if (failed) throw new Error("Sandbox baseline verification failed.");
  return verified;
}
module.exports = { loadSandboxBaseline };

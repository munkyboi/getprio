"use strict";
const fs = require("node:fs");
const { loadSandboxBaseline } = require("./sandboxBaseline");
const ROLE_FILE = "/etc/getprio/sandbox-account-authority-role.json";
const validBaselines = new WeakSet();
const decimal = /^[1-9][0-9]*$/;
function safe(stat) { return stat && stat.uid === 0 && (stat.mode & 0o022) === 0 && stat.nlink === 1 && stat.isFile() && !stat.isSymbolicLink(); }
// Root ownership protects the file, but does not prove its producer measured the
// correct live database or role. That evidence and atomic publication are gates.
function loadSandboxAccountBaseline(release) {
  let fd; let baseline; let failed = false;
  try {
    const base = loadSandboxBaseline(release);
    if (!fs.constants.O_NOFOLLOW) throw new Error();
    const before = fs.lstatSync(ROLE_FILE);
    if (!safe(before) || before.size < 2 || before.size > 1024) throw new Error();
    fd = fs.openSync(ROLE_FILE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    if (!safe(opened) || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error();
    const raw = fs.readFileSync(fd, "utf8");
    const after = fs.fstatSync(fd);
    if (!safe(after) || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size ||
        !Number.isFinite(opened.mtimeMs) || !Number.isFinite(opened.ctimeMs) || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error();
    const role = JSON.parse(raw);
    if (raw !== JSON.stringify(role) || !role || Object.keys(role).sort((a, b) => a.localeCompare(b)).join(",") !== "expiresAt,issuedAt,release,roleId,version" ||
        role.version !== 1 || role.release !== release || typeof role.roleId !== "string" || !decimal.test(role.roleId) ||
        !Number.isSafeInteger(role.issuedAt) || !Number.isSafeInteger(role.expiresAt) || role.issuedAt > Date.now() ||
        role.expiresAt <= Date.now() || role.expiresAt <= role.issuedAt || role.expiresAt > base.expiresAt ||
        role.expiresAt - role.issuedAt > 15 * 60 * 1000) throw new Error();
    baseline = Object.freeze({ clusterId: base.productionClusterId, databaseId: base.productionDatabaseId, roleId: role.roleId, issuedAt: role.issuedAt, expiresAt: role.expiresAt, baseIssuedAt: base.issuedAt, baseExpiresAt: base.expiresAt });
  } catch { failed = true; }
  if (fd !== undefined) { try { fs.closeSync(fd); } catch { failed = true; } }
  if (failed) throw new Error("Sandbox account baseline unavailable.");
  validBaselines.add(baseline); return baseline;
}
async function verifySandboxAccountConnection(client, baseline) {
  try {
    if (!validBaselines.has(baseline) || !client || typeof client.query !== "function" || baseline.expiresAt <= Date.now()) throw new Error();
    const result = await client.query(`SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
      d.oid::text AS database_id, r.oid::text AS role_id, pg_catalog.pg_is_in_recovery() AS replica
      FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()`);
    const row = result?.rows?.length === 1 ? result.rows[0] : null;
    if (!row || row.cluster_id !== baseline.clusterId || row.database_id !== baseline.databaseId || row.role_id !== baseline.roleId || row.replica !== false || baseline.expiresAt <= Date.now()) throw new Error();
    return true;
  } catch { throw new Error("Sandbox account database unavailable."); }
}
module.exports = { loadSandboxAccountBaseline, verifySandboxAccountConnection };

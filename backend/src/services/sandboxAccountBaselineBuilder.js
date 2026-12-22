"use strict";
const { createHash } = require("node:crypto");
const decimal = (value) => typeof value === "string" && /^[1-9][0-9]*$/.test(value);
const fingerprint = (a, b) => createHash("sha256").update(`${a}:${b}`).digest("hex");
const PROBE = `SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
 d.oid::text AS database_id, r.oid::text AS role_id, pg_catalog.pg_is_in_recovery() AS replica
 FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()`;

// Data only: a trusted caller must authenticate the pins and publish atomically.
async function buildSandboxAccountBaseline({ client, base, databaseFingerprint, roleFingerprint, release, now = Date.now } = {}) {
  try {
    if (!client || typeof client.query !== "function" || !base ||
        !/^[a-f0-9]{64}$/.test(databaseFingerprint) || !/^[a-f0-9]{64}$/.test(roleFingerprint) ||
        !/^[a-f0-9]{40}$/.test(release) || base.release !== release ||
        !decimal(base.productionClusterId) || !decimal(base.productionDatabaseId) ||
        !Number.isSafeInteger(base.issuedAt) || !Number.isSafeInteger(base.expiresAt)) throw new Error();
    const result = await client.query(PROBE);
    const row = result?.rows?.length === 1 ? result.rows[0] : null;
    if (!row || ![row.cluster_id, row.database_id, row.role_id].every(decimal) || row.replica !== false ||
        row.cluster_id !== base.productionClusterId || row.database_id !== base.productionDatabaseId ||
        fingerprint(row.cluster_id, row.database_id) !== databaseFingerprint ||
        fingerprint(row.cluster_id, row.role_id) !== roleFingerprint) throw new Error();
    const repeated = await client.query(PROBE);
    const again = repeated?.rows?.length === 1 ? repeated.rows[0] : null;
    if (!again || ["cluster_id", "database_id", "role_id", "replica"].some(key => row[key] !== again[key])) throw new Error();
    const measuredAt = now();
    const issuedAt = base.issuedAt;
    const expiresAt = base.expiresAt;
    if (!Number.isSafeInteger(measuredAt) || issuedAt > measuredAt || expiresAt <= measuredAt ||
        expiresAt <= issuedAt || expiresAt - issuedAt > 15 * 60 * 1000) throw new Error();
    return JSON.stringify({ version: 1, release, roleId: row.role_id, issuedAt, expiresAt });
  } catch { throw new Error("Sandbox account baseline preparation failed."); }
}
module.exports = { buildSandboxAccountBaseline };

"use strict";
const { createHash } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { verifySandboxConnection } = require("./sandboxPoolIdentity");
const PROBE = `SELECT (pg_control_system()).system_identifier::text AS cluster_id,
 d.oid::text AS database_id, r.oid::text AS role_id, pg_is_in_recovery() AS replica
 FROM pg_database d JOIN pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()`;
const numeric = (value) => typeof value === "string" && /^[1-9][0-9]*$/.test(value);
const hash = (a, b) => createHash("sha256").update(`${a}:${b}`).digest("hex");
async function probe(client) {
  const result = await client.query(PROBE);
  if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) throw new Error();
  const row = result.rows[0];
  if (![row.cluster_id, row.database_id, row.role_id].every(numeric) || row.replica !== false) throw new Error();
  return row;
}
// Produces data only; caller must independently authenticate the full expected
// production fingerprints and atomically publish it through a trusted operator.
async function buildSandboxBaseline({ production, sandbox, productionDatabaseFingerprint, productionRoleFingerprint, release } = {}) {
  try {
    if (!production || typeof production.query !== "function" || !sandbox || typeof sandbox.query !== "function" || production === sandbox ||
        typeof productionDatabaseFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(productionDatabaseFingerprint) ||
        typeof productionRoleFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(productionRoleFingerprint) ||
        typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release)) throw new Error();
    const prod = await probe(production); const sand = await probe(sandbox);
    if (hash(prod.cluster_id, prod.database_id) !== productionDatabaseFingerprint || hash(prod.cluster_id, prod.role_id) !== productionRoleFingerprint) throw new Error();
    const verifierPath = pathToFileURL(path.resolve(__dirname, "../../../scripts/verify-sandbox-isolation.mjs")).href;
    const { verifyIsolation } = await import(verifierPath);
    await verifyIsolation(production, sandbox);
    const now = Date.now();
    const baseline = { version: 1, release, issuedAt: now, expiresAt: now + 15 * 60 * 1000,
      clusterId: sand.cluster_id, databaseId: sand.database_id, roleId: sand.role_id,
      productionClusterId: prod.cluster_id, productionDatabaseId: prod.database_id };
    await verifySandboxConnection(sandbox, baseline);
    const prodAgain = await probe(production); const sandAgain = await probe(sandbox);
    for (const key of ["cluster_id", "database_id", "role_id", "replica"]) if (prod[key] !== prodAgain[key] || sand[key] !== sandAgain[key]) throw new Error();
    if (Date.now() >= baseline.expiresAt) throw new Error();
    return JSON.stringify(baseline);
  } catch {
    throw new Error("Sandbox baseline preparation failed.");
  }
}
module.exports = { buildSandboxBaseline };

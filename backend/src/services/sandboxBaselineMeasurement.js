"use strict";
const { Client } = require("pg");
const { createPrimaryClientFactory } = require("./sandboxKeyControlPlane");
const { buildSandboxBaseline } = require("./sandboxBaselineBuilder");
const { createSandboxProvisionClient } = require("../../../scripts/sandbox-provision-client.cjs");
const { createHash } = require("node:crypto");

// Unmounted operator helper. Fingerprint provenance and publication authority
// must be established externally; these URLs must never come from API input.
async function measureSandboxBaseline({ productionUrl, sandboxUrl, productionDatabaseFingerprint, productionRoleFingerprint, release,
  sandboxBridge = false, sandboxClusterFingerprint, sandboxDatabaseId, sandboxRoleId, timeoutMs = 3000 } = {}) {
  const clients = []; let output; let failed = false;
  const bounded = async (operation) => {
    let timer;
    try { return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), timeoutMs + 1500); })]); }
    finally { clearTimeout(timer); }
  };
  try {
    if (typeof sandboxBridge !== "boolean") throw new Error();
    const createProduction = createPrimaryClientFactory({ connectionString: productionUrl, Client, timeoutMs });
    const createSandbox = sandboxBridge
      ? () => createSandboxProvisionClient({ connectionString: sandboxUrl, Client, timeoutMs })
      : createPrimaryClientFactory({ connectionString: sandboxUrl, Client, timeoutMs });
    for (const create of [createProduction, createSandbox]) {
      const client = create(); clients.push(client);
      await bounded(() => client.connect());
      await bounded(() => client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"));
      const settings = await bounded(() => client.query(`SELECT name, setting FROM pg_settings WHERE name IN ('statement_timeout', 'idle_in_transaction_session_timeout')`));
      if (!settings || !Array.isArray(settings.rows) || settings.rows.length !== 2 ||
          !["statement_timeout", "idle_in_transaction_session_timeout"].every((name) => settings.rows.some((row) =>
            row.name === name && /^\d+$/.test(String(row.setting)) && Number(row.setting) > 0 && Number(row.setting) <= timeoutMs))) throw new Error();
    }
    output = await bounded(() => buildSandboxBaseline({ production: clients[0], sandbox: clients[1], productionDatabaseFingerprint, productionRoleFingerprint, release }));
    if (sandboxBridge) {
      if (typeof sandboxClusterFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(sandboxClusterFingerprint) ||
          ![sandboxDatabaseId,sandboxRoleId].every(value => typeof value === 'string' && /^[1-9]\d*$/.test(value))) throw new Error();
      const baseline = JSON.parse(output);
      if (typeof baseline.clusterId !== 'string' || createHash('sha256').update(baseline.clusterId).digest('hex') !== sandboxClusterFingerprint ||
          baseline.databaseId !== sandboxDatabaseId || baseline.roleId !== sandboxRoleId) throw new Error();
    }
  } catch { failed = true; }
  for (const client of clients.reverse()) {
    try { await bounded(() => client.query("ROLLBACK")); } catch { failed = true; }
    try { await bounded(() => client.end()); } catch { failed = true; }
  }
  if (failed || typeof output !== "string") throw new Error("Sandbox baseline measurement failed.");
  return output;
}
module.exports = { measureSandboxBaseline };

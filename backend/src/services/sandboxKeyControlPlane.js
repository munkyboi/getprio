"use strict";
const { createSandboxKeyAuthorization } = require("./sandboxKeyAuthorization");
const { createSandboxKeyHandler, createSandboxKeyHasher } = require("./sandboxKeyTransport");
const { startSandboxKeyListener } = require("./sandboxKeyListener");

// createClient must return a NEW dedicated pg.Client each time, configured
// with a read-only control-plane role and bounded connection/query timeouts.
// Never pass a pool client or a sandbox database connection here.
function createPrimaryQuery({ createClient }) {
  if (typeof createClient !== "function") throw new TypeError("A primary client factory is required.");
  const seen = new WeakSet();
  return async function query(sql, params) {
    let client;
    let transactionStarted = false;
    try {
      client = createClient();
      if (!client || typeof client !== "object" || seen.has(client) || typeof client.connect !== "function" ||
          typeof client.query !== "function" || typeof client.end !== "function") throw new Error("invalid client");
      seen.add(client);
      await client.connect();
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
      transactionStarted = true;
      const primary = await client.query("SELECT pg_is_in_recovery() AS is_replica");
      if (!primary || !Array.isArray(primary.rows) || primary.rows.length !== 1 || primary.rows[0].is_replica !== false) throw new Error("not a primary");
      const result = await client.query(sql, params);
      await client.query("COMMIT");
      transactionStarted = false;
      return result;
    } catch {
      if (transactionStarted) { try { await client.query("ROLLBACK"); } catch {} }
      throw new Error("Sandbox authorization is unavailable.");
    } finally {
      if (client && typeof client.end === "function") { try { await client.end(); } catch {} }
    }
  };
}

// Explicit startup only: this module does not mount routes or start itself.
async function startSandboxKeyControlPlane({ directory, groupId, token, pepper, createClient, timeoutMs = 3000 }) {
  const query = createPrimaryQuery({ createClient });
  const authorize = createSandboxKeyAuthorization({ query });
  const hashKey = createSandboxKeyHasher({ pepper, maxConcurrent: 1 });
  const handler = createSandboxKeyHandler({ token, hashKey, authorize, maxConcurrent: 8, timeoutMs });
  return startSandboxKeyListener({ directory, groupId, handler, timeoutMs });
}
module.exports = { createPrimaryQuery, startSandboxKeyControlPlane };

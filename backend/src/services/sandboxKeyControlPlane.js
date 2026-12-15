"use strict";
const { createSandboxKeyAuthorization } = require("./sandboxKeyAuthorization");
const { createSandboxKeyHandler, createSandboxKeyHasher } = require("./sandboxKeyTransport");
const { startSandboxKeyListener } = require("./sandboxKeyListener");
const { loadSandboxKeyBaseline, verifySandboxKeyConnection } = require("./sandboxKeyAuthorityBaseline");

// createClient must return a NEW dedicated pg.Client each time, configured
// with a read-only control-plane role and bounded connection/query timeouts.
// Never pass a pool client or a sandbox database connection here.
function createPrimaryQuery({ createClient, timeoutMs = 3000, verifyClient }) {
  if (typeof createClient !== "function" || (verifyClient !== undefined && typeof verifyClient !== "function") || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new TypeError("A bounded primary client factory is required.");
  const seen = new WeakSet();
  return async function query(sql, params) {
    let client;
    let owned = false;
    let transactionStarted = false;
    try {
      client = createClient();
      if (!client || typeof client !== "object" || seen.has(client) || typeof client.connect !== "function" ||
          typeof client.query !== "function" || typeof client.end !== "function") throw new Error("invalid client");
      seen.add(client);
      owned = true;
      await client.connect();
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
      transactionStarted = true;
      const primary = await client.query("SELECT pg_is_in_recovery() AS is_replica");
      if (!primary || !Array.isArray(primary.rows) || primary.rows.length !== 1 || primary.rows[0].is_replica !== false) throw new Error("not a primary");
      const settings = await client.query(`SELECT name, setting FROM pg_settings WHERE name IN ('statement_timeout', 'idle_in_transaction_session_timeout')`);
      if (!settings || !Array.isArray(settings.rows) || settings.rows.length !== 2 ||
          !["statement_timeout", "idle_in_transaction_session_timeout"].every((name) => settings.rows.some((row) =>
            row.name === name && /^\d+$/.test(String(row.setting)) && Number(row.setting) > 0 && Number(row.setting) <= timeoutMs))) throw new Error("unsafe timeouts");
      const privileges = await client.query(`SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
        EXISTS (SELECT 1 FROM pg_roles p WHERE (p.rolsuper OR p.rolcreatedb OR p.rolcreaterole OR p.rolreplication OR p.rolbypassrls)
          AND pg_has_role(current_user, p.oid, 'MEMBER')) AS elevated_member,
        EXISTS (SELECT 1 FROM unnest(ARRAY['developer_api_keys', 'developer_projects', 'developer_accounts']) AS t(name)
          WHERE has_table_privilege(current_user, name, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(current_user, name, 'INSERT,UPDATE,REFERENCES')) AS can_write
        FROM pg_roles r WHERE r.rolname = current_user`);
      const role = privileges?.rows?.length === 1 ? privileges.rows[0] : null;
      if (!role || ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls", "elevated_member", "can_write"].some((field) => role[field] !== false)) throw new Error("unsafe role");
      if (verifyClient && await verifyClient(client) !== true) throw new Error("identity mismatch");
      const result = await client.query(sql, params);
      if (verifyClient && await verifyClient(client) !== true) throw new Error("identity mismatch");
      await client.query("COMMIT");
      transactionStarted = false;
      return result;
    } catch {
      if (transactionStarted) { try { await client.query("ROLLBACK"); } catch { /* Preserve the original generic failure. */ } }
      throw new Error("Sandbox authorization is unavailable.");
    } finally {
      if (owned && client && typeof client.end === "function") { try { await client.end(); } catch { /* Preserve the original generic failure. */ } }
    }
  };
}

// Construct clients with bounded connection, query and server-side statement
// timeouts. A fresh Client is required per authorization; never use a pool.
function createPrimaryClientFactory({ connectionString, Client, timeoutMs = 3000 }) {
  if (typeof connectionString !== "string" || !connectionString || typeof Client !== "function" ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new TypeError("Invalid primary client configuration.");
  let parsed;
  try { parsed = new URL(connectionString); } catch { throw new TypeError("Invalid primary client configuration."); }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname ||
      [...parsed.searchParams.keys()].some((key) => key !== "sslmode") || parsed.searchParams.getAll("sslmode").length > 1) {
    throw new TypeError("Invalid primary client configuration.");
  }
  const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  const sslmode = parsed.searchParams.get("sslmode");
  if (!(sslmode === "verify-full" || (local && (sslmode === null || sslmode === "disable")))) {
    throw new TypeError("Invalid primary client configuration.");
  }
  return () => new Client({ connectionString, connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs + 1000, statement_timeout: timeoutMs, idle_in_transaction_session_timeout: timeoutMs,
    options: `-c statement_timeout=${timeoutMs} -c idle_in_transaction_session_timeout=${timeoutMs}` });
}

// Explicit startup only: this module does not mount routes or start itself.
function createSandboxKeyQuery({ connectionString, Client, release, timeoutMs = 3000, queryFactory = createPrimaryQuery },
  { loadBaseline = loadSandboxKeyBaseline, verifyConnection = verifySandboxKeyConnection } = {}) {
  if (typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release)) throw new TypeError("Key release identity required.");
  const createClient = createPrimaryClientFactory({ connectionString, Client, timeoutMs });
  const snapshots = new WeakMap();
  const verifyClient = async (client) => {
    const baseline = loadBaseline(release), previous = snapshots.get(client);
    if (previous && JSON.stringify(previous) !== JSON.stringify(baseline)) throw new Error("Key baseline changed.");
    if (await verifyConnection(client, baseline) !== true) throw new Error("Key authority identity unavailable.");
    if (previous) snapshots.delete(client); else snapshots.set(client, baseline);
    return true;
  };
  return queryFactory({ createClient, timeoutMs, verifyClient });
}

async function startSandboxKeyControlPlane({ directory, groupId, token, pepper, connectionString, Client, release, timeoutMs = 3000 }, dependencies) {
  const query = createSandboxKeyQuery({ connectionString, Client, release, timeoutMs }, dependencies);
  const authorize = createSandboxKeyAuthorization({ query });
  const hashKey = createSandboxKeyHasher({ pepper, maxConcurrent: 1 });
  const handler = createSandboxKeyHandler({ token, hashKey, authorize, maxConcurrent: 8, timeoutMs });
  return startSandboxKeyListener({ directory, groupId, handler, timeoutMs });
}
module.exports = { createPrimaryQuery, createPrimaryClientFactory, createSandboxKeyQuery, startSandboxKeyControlPlane };

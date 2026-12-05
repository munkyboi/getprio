"use strict";

// This is a count-only planning snapshot, never an export or a migration.
// Callers must supply a new dedicated PG client with bounded connect/query
// timeouts and independently verify the connected database identity.
const COUNTS = `SELECT
  (SELECT count(*) FROM developer_api_profiles WHERE environment = 'sandbox') AS profiles,
  (SELECT count(*) FROM developer_api_tickets WHERE environment = 'sandbox') AS tickets,
  (SELECT count(*) FROM developer_api_ticket_events WHERE environment = 'sandbox') AS ticket_events,
  (SELECT count(*) FROM developer_api_operations WHERE environment = 'sandbox') AS operations,
  (SELECT count(*) FROM developer_webhook_registrations WHERE environment = 'sandbox') AS webhook_registrations,
  (SELECT count(*) FROM developer_project_rate_limits WHERE environment = 'sandbox') AS rate_limits,
  (SELECT count(*) FROM developer_api_keys WHERE environment = 'sandbox') AS keys,
  (SELECT count(*) FROM developer_project_test_accounts) AS test_accounts,
  (SELECT count(*) FROM developer_sandbox_daily_allowances) AS daily_allowances`;
const FIELDS = Object.freeze(["profiles", "tickets", "ticket_events", "operations", "webhook_registrations", "rate_limits", "keys", "test_accounts", "daily_allowances"]);
function createSandboxMigrationInventory({ createClient }) {
  if (typeof createClient !== "function") throw new TypeError("A dedicated database client factory is required.");
  const seen = new WeakSet();
  return async function inventory() {
    let client;
    let owned = false;
    let started = false;
    try {
      client = createClient();
      if (!client || typeof client !== "object" || seen.has(client) || typeof client.connect !== "function" || typeof client.query !== "function" || typeof client.end !== "function") throw new Error("invalid client");
      seen.add(client);
      owned = true;
      await client.connect();
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      started = true;
      await client.query("SET LOCAL statement_timeout = '3s'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '3s'");
      const primary = await client.query("SELECT pg_is_in_recovery() AS is_replica");
      if (!primary || !Array.isArray(primary.rows) || primary.rows.length !== 1 || primary.rows[0].is_replica !== false) throw new Error("not primary");
      const result = await client.query(COUNTS);
      if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) throw new Error("invalid counts");
      const counts = {};
      for (const name of FIELDS) {
        const raw = result.rows[0][name];
        if (!(typeof raw === "string" && /^(0|[1-9][0-9]*)$/.test(raw)) && !(typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0)) throw new Error("invalid count");
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid count");
        counts[name] = value;
      }
      await client.query("COMMIT");
      started = false;
      return counts;
    } catch {
      if (started) { try { await client.query("ROLLBACK"); } catch { /* Close the dedicated client below. */ } }
      throw new Error("Sandbox migration inventory is unavailable.");
    } finally {
      if (owned && client && typeof client.end === "function") { try { await client.end(); } catch { /* Keep failures generic. */ } }
    }
  };
}
module.exports = { createSandboxMigrationInventory };

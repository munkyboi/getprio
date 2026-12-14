"use strict";
const { buildSandboxAccountBaseline } = require("./sandboxAccountBaselineBuilder");

// Data only: the operator must authenticate its inputs and publish the result.
async function measureSandboxAccountBaseline({ createClient, base, databaseFingerprint, roleFingerprint, release, timeoutMs = 3000 } = {}) {
  if (typeof createClient !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000)
    throw new Error("Sandbox account baseline measurement failed.");
  let client; let output; let failed = false;
  const bounded = async (operation) => {
    let timer;
    try { return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), timeoutMs + 1500); })]); }
    finally { clearTimeout(timer); }
  };
  try {
    client = createClient();
    if (!client || !["connect", "query", "end"].every(name => typeof client[name] === "function")) throw new Error();
    await bounded(() => client.connect());
    await bounded(() => client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"));
    const settings = await bounded(() => client.query("SELECT name, setting FROM pg_settings WHERE name IN ('statement_timeout', 'idle_in_transaction_session_timeout')"));
    if (!Array.isArray(settings?.rows) || settings.rows.length !== 2 ||
        !["statement_timeout", "idle_in_transaction_session_timeout"].every(name => settings.rows.some(row =>
          row.name === name && /^\d+$/.test(String(row.setting)) && Number(row.setting) > 0 && Number(row.setting) <= timeoutMs))) throw new Error();
    output = await bounded(() => buildSandboxAccountBaseline({ client, base, databaseFingerprint, roleFingerprint, release }));
  } catch { failed = true; }
  if (client && typeof client.query === "function") { try { await bounded(() => client.query("ROLLBACK")); } catch { failed = true; } }
  if (client && typeof client.end === "function") { try { await bounded(() => client.end()); } catch { failed = true; } }
  if (failed || typeof output !== "string") throw new Error("Sandbox account baseline measurement failed.");
  return output;
}
module.exports = { measureSandboxAccountBaseline };

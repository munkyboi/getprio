"use strict";
const { verifySandboxConnection } = require("./sandboxPoolIdentity");
const verifiedPools = new WeakSet();

// Unmounted adapter. Only operations using this wrapper are checked; callers
// must protect the baseline and prevent session identity changes after checkout.
function createSandboxVerifiedPool({ pool, loadBaseline }) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.end !== "function" || typeof loadBaseline !== "function") {
    throw new TypeError("Sandbox pool dependencies are required.");
  }
  async function connect() {
    let client;
    try {
      client = await pool.connect();
      if (!client || typeof client.release !== "function") throw new Error();
      const baseline = await loadBaseline();
      await verifySandboxConnection(client, baseline);
      if (!Number.isSafeInteger(baseline.expiresAt) || baseline.expiresAt <= Date.now()) throw new Error();
      return client;
    } catch {
      if (client && typeof client.release === "function") { try { client.release(true); } catch { /* Failure remains generic. */ } }
      throw new Error("Sandbox database connection unavailable.");
    }
  }
  async function query(...args) {
    const client = await connect();
    try {
      const result = await client.query(...args);
      client.release();
      return result;
    } catch {
      try { client.release(true); } catch { /* Failure remains generic. */ }
      throw new Error("Sandbox database query failed.");
    }
  }
  const wrapper = Object.freeze({ connect, query, end: () => pool.end() });
  verifiedPools.add(wrapper);
  return wrapper;
}
function isSandboxVerifiedPool(pool) { return !!pool && verifiedPools.has(pool); }
module.exports = { createSandboxVerifiedPool, isSandboxVerifiedPool };

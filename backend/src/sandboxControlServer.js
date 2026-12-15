"use strict";
const path = require("node:path");
const { startSandboxKeyControlPlane, createPrimaryQuery, createSandboxKeyQuery } = require("./services/sandboxKeyControlPlane");
const { createSandboxKeyAuthorization } = require("./services/sandboxKeyAuthorization");

// This dedicated process receives only the authority DB credential, key
// pepper and private transport token. It is never started by the main app.
function loadSandboxControlConfig(source) {
  const directory = source.SANDBOX_CONTROL_SOCKET_DIR;
  const group = source.SANDBOX_CONTROL_GROUP_ID;
  const token = source.SANDBOX_CONTROL_TOKEN;
  const connectionString = source.SANDBOX_CONTROL_DATABASE_URL;
  const release = source.SANDBOX_CONTROL_RELEASE;
  // Must match the existing key issuance fallback exactly; this value stays
  // in the control process and is never given to the sandbox data plane.
  const pepper = source.DEVELOPER_API_KEY_PEPPER || source.JWT_SECRET;
  if (typeof directory !== "string" || !path.isAbsolute(directory) || path.resolve(directory) !== directory ||
      typeof group !== "string" || !/^[1-9][0-9]{0,9}$/.test(group) || Number(group) > 2147483647 ||
      typeof token !== "string" || !/^[A-Za-z0-9_-]{43,256}$/.test(token) ||
      typeof pepper !== "string" || !pepper || typeof connectionString !== "string" || !connectionString ||
      typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release)) {
    throw new Error("Invalid sandbox control configuration.");
  }
  return { directory, groupId: Number(group), token, pepper, connectionString, release };
}

async function startControlFromEnv(source, { Client, start = startSandboxKeyControlPlane, queryFactory = createPrimaryQuery } = {}) {
  if (typeof Client !== "function" || typeof start !== "function" || typeof queryFactory !== "function") throw new Error("Invalid sandbox control configuration.");
  const config = loadSandboxControlConfig(source);
  // Prove the configured authority is reachable, primary and read-only before
  // accepting any socket traffic. Key/pepper parity is a separate release gate.
  const query = createSandboxKeyQuery({ connectionString: config.connectionString, Client, release: config.release, queryFactory });
  const result = await query("SELECT 1 AS ready", []);
  if (!result || !Array.isArray(result.rows) || result.rows.length !== 1 || result.rows[0].ready !== 1) throw new Error("Sandbox control readiness failed.");
  // Exercise the exact joins and column privileges without disclosing records.
  const authorize = createSandboxKeyAuthorization({ query });
  if (await authorize("0".repeat(64)) !== null) throw new Error("Sandbox control readiness failed.");
  return start({ ...config, Client });
}

async function main() {
  const { Client } = require("pg");
  const { server } = await startControlFromEnv(process.env, { Client });
  const stop = () => server.close(() => { process.exitCode = 0; });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
if (require.main === module) {
  main().catch(() => {
    // Errors or environment values must not be serialized to logs.
    console.error("Sandbox control process could not start safely.");
    process.exitCode = 1;
  });
}
module.exports = { loadSandboxControlConfig, startControlFromEnv };

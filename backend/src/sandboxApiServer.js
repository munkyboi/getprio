"use strict";
// This starts only the developer sandbox API on loopback. Before use, the
// operator must independently establish OS egress/socket isolation, baseline
// provenance, separate database privileges and control-plane readiness.
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { assertSandboxCredentialBoundary } = require("./services/sandboxRuntimePolicy");
const { loadSandboxBaseline } = require("./services/sandboxBaseline");
const { verifySandboxConnection } = require("./services/sandboxPoolIdentity");
const { createPrimaryClientFactory } = require("./services/sandboxKeyControlPlane");
const { prepareSandboxRuntime } = require("./services/sandboxApiRuntime");

async function bounded(operation) {
  let timer;
  try {
    await Promise.race([Promise.resolve().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), 1000); })]);
  } finally { clearTimeout(timer); }
}

function createBrowserCors() {
  const { createBrowserCorsMiddleware } = require("./services/browserSurfaceUrls");
  return createBrowserCorsMiddleware(require("./config/env"), require("cors"));
}

async function startSandboxApi({ environment, uid, release, Pool, Client, express, prepare = prepareSandboxRuntime, createCors = createBrowserCors } = {}) {
  let runtime;
  try {
    assertSandboxCredentialBoundary(environment);
    if (!Number.isInteger(uid) || uid <= 0 || !/^[a-f0-9]{40}$/.test(release) ||
        !environment.DATABASE_URL || typeof Pool !== "function" || typeof Client !== "function" || typeof express !== "function") throw new Error();
    // Validate protocol, TLS policy and forbid URL overrides before creating a pool.
    createPrimaryClientFactory({ connectionString: environment.DATABASE_URL, Client });
    const preflight = {
      beforeImports: async () => { loadSandboxBaseline(release); return true; },
      verifyPool: async (pool) => {
        const client = await pool.connect();
        try { return await verifySandboxConnection(client, loadSandboxBaseline(release)); }
        finally { client.release(); }
      }
    };
    runtime = await prepare({ preflight, release, createRawPool: async () => new Pool({
      connectionString: environment.DATABASE_URL, connectionTimeoutMillis: 3000,
      query_timeout: 4000, statement_timeout: 3000, idle_in_transaction_session_timeout: 3000
    }) });
    const app = express();
    app.use(createCors());
    app.use(express.json({ limit: "1mb" }));
    app.use("/v1", runtime.router);
    const server = await new Promise((resolve, reject) => {
      const listener = app.listen(5051, "127.0.0.1", () => resolve(listener));
      listener.once("error", reject);
    });
    return { server, close: async () => {
      let failed = false;
      try { await bounded(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))); }
      catch { failed = true; try { server.closeAllConnections?.(); } catch { /* still close the pool */ } }
      try { await bounded(() => runtime.close()); } catch { failed = true; }
      if (failed) throw new Error("Sandbox API shutdown failed.");
    } };
  } catch {
    if (runtime) { try { await bounded(() => runtime.close()); } catch { /* process must exit on failure */ } }
    throw new Error("Sandbox API could not start safely.");
  }
}
function readSandboxRelease(runGit = execFileSync) {
  const checkout = path.resolve(__dirname, "../..");
  return runGit("/usr/bin/git", ["-c", `safe.directory=${checkout}`, "-C", checkout, "rev-parse", "--verify", "HEAD"],
    { encoding: "utf8", timeout: 5000, env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}
async function main() {
  const release = readSandboxRelease();
  const { Pool, Client } = require("pg");
  const express = require("express");
  const running = await startSandboxApi({ environment: process.env, uid: process.getuid?.(), release, Pool, Client, express });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { running.close().then(() => process.exit(0), () => process.exit(1)); });
}
if (require.main === module) main().catch(() => { console.error("Sandbox API could not start safely."); process.exit(1); });
module.exports = { startSandboxApi, readSandboxRelease };

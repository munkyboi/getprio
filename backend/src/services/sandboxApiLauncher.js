"use strict";

// Unmounted orchestration only: the caller must provide independently verified
// preflight and pool checks, not values supplied by an API request.
const { assertSandboxCredentialBoundary } = require("./sandboxRuntimePolicy");
const { composeSandboxApi } = require("./sandboxApiComposition");

async function closePoolBounded(pool) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => pool.end()),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Pool cleanup timed out.")), 1000); })
    ]);
  } finally { clearTimeout(timer); }
}

async function prepareSandboxApi({ preflight, loadPool, loadModules, lookup, project, consume } = {}) {
  let ownedPool;
  try {
    assertSandboxCredentialBoundary(process.env);
    if (!process.env.DATABASE_URL || ["NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "LD_LIBRARY_PATH"].some((name) => process.env[name]) ||
        Object.keys(process.env).some((name) => name.startsWith("DYLD_") && process.env[name])) throw new Error("Unsafe launcher environment.");
    if (!preflight || typeof preflight.beforeImports !== "function" || typeof preflight.verifyPool !== "function" ||
        typeof loadPool !== "function" || typeof loadModules !== "function") throw new Error("Launcher dependencies required.");
    const before = JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)));
    const unchanged = () => JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))) === before;
    const router = await composeSandboxApi({ environment: process.env, lookup, project, consume,
      preflight: async () => (await preflight.beforeImports()) === true && unchanged(),
      load: async () => {
        const pool = await loadPool();
        if (!pool || typeof pool.end !== "function") throw new Error("Pool lifecycle unavailable.");
        ownedPool = pool;
        if ((await preflight.verifyPool(pool)) !== true || !unchanged()) throw new Error("Pool verification failed.");
        const modules = await loadModules(pool);
        if (!unchanged()) throw new Error("Environment changed.");
        return modules;
      }
    });
    if (!unchanged()) throw new Error("Environment changed.");
    return { router, pool: ownedPool };
  } catch {
    if (ownedPool) { try { await closePoolBounded(ownedPool); } catch { /* Caller must treat preparation failure as fatal. */ } }
    throw new Error("Sandbox launcher preparation failed.");
  }
}
module.exports = { prepareSandboxApi };

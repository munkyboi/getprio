"use strict";

// Unmounted orchestration only: the caller must provide independently verified
// preflight and pool checks, not values supplied by an API request.
const { assertSandboxCredentialBoundary } = require("./sandboxRuntimePolicy");
const { composeSandboxApi } = require("./sandboxApiComposition");

async function prepareSandboxApi({ preflight, loadPool, loadModules, lookup, project, consume } = {}) {
  try {
    assertSandboxCredentialBoundary(process.env);
    if (!process.env.DATABASE_URL || ["NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "LD_LIBRARY_PATH"].some((name) => process.env[name]) ||
        Object.keys(process.env).some((name) => name.startsWith("DYLD_") && process.env[name])) throw new Error("Unsafe launcher environment.");
    if (!preflight || typeof preflight.beforeImports !== "function" || typeof preflight.verifyPool !== "function" ||
        typeof loadPool !== "function" || typeof loadModules !== "function") throw new Error("Launcher dependencies required.");
    const before = JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)));
    const unchanged = () => JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))) === before;
    return await composeSandboxApi({ environment: process.env, lookup, project, consume,
      preflight: async () => (await preflight.beforeImports()) === true && unchanged(),
      load: async () => {
        const pool = await loadPool();
        if (!pool || (await preflight.verifyPool(pool)) !== true || !unchanged()) throw new Error("Pool verification failed.");
        const modules = await loadModules(pool);
        if (!unchanged()) throw new Error("Environment changed.");
        return modules;
      }
    });
  } catch {
    throw new Error("Sandbox launcher preparation failed.");
  }
}
module.exports = { prepareSandboxApi };

"use strict";
const { prepareSandboxApi } = require("./sandboxApiLauncher");

let state = "idle";

// Unmounted assembly only. The caller must supply a trusted, independently
// verified preflight and a sandbox-only raw pool factory, and must exit on error.
async function prepareSandboxRuntime({ preflight, createRawPool, release } = {}) {
  if (state !== "idle") throw new Error("Sandbox runtime preparation failed.");
  state = "starting";
  let lookup; let project; let consume; let verified;
  try {
    if (!preflight || typeof preflight.beforeImports !== "function" || typeof preflight.verifyPool !== "function" ||
        typeof createRawPool !== "function" || typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release)) throw new Error();
    const result = await prepareSandboxApi({
      preflight: {
        beforeImports: () => preflight.beforeImports(),
        verifyPool: async (raw) => {
          if (await preflight.verifyPool(raw) !== true) return false;
          const { loadSandboxBaseline } = require("./sandboxBaseline");
          const { createSandboxVerifiedPool } = require("./sandboxVerifiedPool");
          verified = createSandboxVerifiedPool({ pool: raw, loadBaseline: () => loadSandboxBaseline(release) });
          const client = await verified.connect();
          client.release();
          return true;
        }
      },
      loadPool: createRawPool,
      loadModules: async () => {
        const db = require("../config/db");
        db.bindSandboxPool(verified);
        const { createSandboxKeyClient } = require("./sandboxKeyTransport");
        const { createSandboxIdentityProjection } = require("../repositories/sandboxIdentityProjection");
        lookup = createSandboxKeyClient({ socketPath: process.env.SANDBOX_KEY_SOCKET_PATH, token: process.env.SANDBOX_CONTROL_TOKEN });
        project = createSandboxIdentityProjection({ connect: verified.connect });
        consume = require("../repositories/developerApiRateLimits").consume;
        return { createSandboxKeyAuthentication: require("../middleware/sandboxKeyAuthentication").createSandboxKeyAuthentication,
          createSandboxDeveloperApiRouter: require("../routes/developerApiRoutes").createSandboxDeveloperApiRouter };
      },
      lookup: (...args) => lookup(...args), project: (...args) => project(...args), consume: (...args) => consume(...args)
    });
    state = "ready";
    return Object.freeze({ router: result.router, close: () => verified.end() });
  } catch {
    state = "failed";
    throw new Error("Sandbox runtime preparation failed.");
  }
}
module.exports = { prepareSandboxRuntime };

"use strict";

const { assertSandboxCredentialBoundary } = require("./sandboxRuntimePolicy");

// Unmounted composition helper. The caller owns and must independently verify
// preflight, DB pool identity, socket ownership and operating-system isolation.
// It intentionally imports no router or database before preflight succeeds.
async function composeSandboxApi({ environment, preflight, lookup, project, consume, load } = {}) {
  assertSandboxCredentialBoundary(environment);
  for (const dependency of [preflight, lookup, project, consume, load]) {
    if (typeof dependency !== "function") throw new TypeError("Sandbox API dependencies are required.");
  }
  try {
    if (await preflight() !== true) throw new Error("Preflight failed.");
    const modules = await load();
    if (typeof modules?.createSandboxKeyAuthentication !== "function" || typeof modules?.createSandboxDeveloperApiRouter !== "function") {
      throw new Error("Sandbox API modules are required.");
    }
    const authenticate = modules.createSandboxKeyAuthentication({ lookup, project, consume });
    if (typeof authenticate !== "function") throw new Error("Sandbox authentication is required.");
    return await modules.createSandboxDeveloperApiRouter({ authenticate });
  } catch {
    throw new Error("Sandbox API preparation failed.");
  }
}
module.exports = { composeSandboxApi };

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
  let modules;
  try {
    if (await preflight() !== true) throw new Error("Preflight failed.");
    modules = await load();
  } catch {
    throw new Error("Sandbox API preparation failed.");
  }
  if (typeof modules?.createSandboxKeyAuthentication !== "function" || typeof modules?.createSandboxDeveloperApiRouter !== "function") {
    throw new TypeError("Sandbox API modules are required.");
  }
  const authenticate = modules.createSandboxKeyAuthentication({ lookup, project, consume });
  if (typeof authenticate !== "function") throw new TypeError("Sandbox authentication is required.");
  return modules.createSandboxDeveloperApiRouter({ authenticate });
}
module.exports = { composeSandboxApi };

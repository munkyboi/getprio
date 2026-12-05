"use strict";
const { createSandboxAccountControlPlane } = require("./sandboxAccountControlPlane");
const { createSandboxAccountHandler } = require("./sandboxAccountTransport");
const { startSandboxKeyListener } = require("./sandboxKeyListener");

// Explicit startup only. A trusted operator must establish database and role
// identity, extension trust, credential isolation and a separate protected
// socket directory before calling; a Boolean supplied by a request is not proof.
async function startSandboxAccountService({ preflight, directory, groupId, token, connectionString, Client, release, timeoutMs = 3000 } = {}) {
  try {
    if (typeof preflight !== "function" || await preflight() !== true) throw new Error();
    const resolve = createSandboxAccountControlPlane({ connectionString, Client, release, timeoutMs });
    // Exercise the actual guarded query and required column grants before bind.
    // Discard the result: this is not an account-existence endpoint.
    await resolve("sb_00000000");
    const handler = createSandboxAccountHandler({ token, resolve, timeoutMs });
    return await startSandboxKeyListener({ directory, groupId, handler, timeoutMs });
  } catch {
    throw new Error("Sandbox account service unavailable.");
  }
}
module.exports = { startSandboxAccountService };

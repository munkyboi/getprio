"use strict";
const { createAuthorityBaseline } = require("./sandboxAuthorityBaseline");
const baseline = createAuthorityBaseline("/etc/getprio/sandbox-key-authority-role.json", "Sandbox key");
module.exports = { loadSandboxKeyBaseline: baseline.loadSandboxAccountBaseline, verifySandboxKeyConnection: baseline.verifySandboxAccountConnection };

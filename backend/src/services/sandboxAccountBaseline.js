"use strict";
const { createAuthorityBaseline } = require("./sandboxAuthorityBaseline");
module.exports = createAuthorityBaseline("/etc/getprio/sandbox-account-authority-role.json", "Sandbox account");

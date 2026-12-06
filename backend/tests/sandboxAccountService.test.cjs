"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const { spawnSync } = require("node:child_process"); const path = require("node:path");
const child = String.raw`
const assert = require('node:assert/strict'), Module = require('node:module'), path = require('node:path');
const target = path.resolve(process.cwd(), 'backend/src/services/sandboxAccountService.js');
const scenario = process.env.FIXTURE_SCENARIO, old = Module._load, steps = [];
Module._load = function(name, parent, main) {
  if (parent.filename === target) {
    if (name === './sandboxAccountControlPlane') return { createSandboxAccountControlPlane: () => { steps.push('control'); return async () => { steps.push('readiness'); if (scenario === 'readiness') throw Error('private'); return null; }; } };
    if (name === './sandboxAccountTransport') return { createSandboxAccountHandler: () => { steps.push('handler'); return () => {}; } };
    if (name === './sandboxKeyListener') return { startSandboxKeyListener: async () => { steps.push('listen'); if (scenario === 'listener') throw Error('private'); return { server: {} }; } };
  }
  return old.apply(this, arguments);
};
const { startSandboxAccountService } = require(target);
(async () => {
  const options = { preflight: async () => { steps.push('preflight'); return scenario !== 'preflight'; } };
  if (scenario) await assert.rejects(startSandboxAccountService(options), e => e.message === 'Sandbox account service unavailable.');
  else await startSandboxAccountService(options);
  const expected = scenario === 'preflight' ? ['preflight'] : scenario === 'readiness' ? ['preflight','control','readiness'] : ['preflight','control','readiness','handler','listen'];
  assert.deepEqual(steps, expected);
})().catch(() => { process.exitCode = 1; });`;
for (const scenario of ["", "preflight", "readiness", "listener"]) test(`service startup ${scenario || "succeeds after readiness"}`, () => {
  const result = spawnSync(process.execPath, ["-e", child], { cwd: path.resolve(__dirname, "../.."), env: { PATH: process.env.PATH, FIXTURE_SCENARIO: scenario }, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

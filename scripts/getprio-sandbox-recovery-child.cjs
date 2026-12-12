'use strict';
// Only the pinned checkout and its pinned dependency tree may resolve CJS.
const M = require('node:module');
const path = require('node:path');
const allowed = ['backend','scripts','database','node_modules'].map(x => path.resolve(process.cwd(), x));
const original = M._resolveFilename;
M._resolveFilename = function (...args) {
  const result = original.apply(this, args);
  if (typeof result !== 'string') throw new Error('Invalid module');
  if (result.startsWith('node:') || M.builtinModules.includes(result)) return result;
  if (!path.isAbsolute(result) || !allowed.some(root => result.startsWith(root + path.sep))) throw new Error('Invalid module');
  return result;
};
const { Client } = M.createRequire(path.resolve(process.cwd(), 'backend/package.json'))('pg');
const { createPrimaryClientFactory } = require('../backend/src/services/sandboxKeyControlPlane');
const { createSandboxProvisionClient } = require('./sandbox-provision-client.cjs');
const { verifySandboxRecovery } = require('./getprio-sandbox-recovery.cjs');
let input = '';
const deadline = setTimeout(() => process.exit(1), 90000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', part => { input += part; if (input.length > 32768) process.exit(1); });
process.stdin.on('error', () => process.exit(1));
process.stdin.on('end', async () => {
  const clients = [];
  try {
    const value = JSON.parse(input);
    const target = new URL(value.adminUrl); target.pathname = '/getprio_sandbox';
    const primary = connectionString => createPrimaryClientFactory({ connectionString, Client, timeoutMs:30000 })();
    const sandbox = connectionString => value.receipt?.version === 2
      ? createSandboxProvisionClient({ connectionString, Client, timeoutMs:30000 }) : primary(connectionString);
    clients.push(sandbox(value.adminUrl), primary(value.productionUrl), sandbox(target.href));
    await clients[0].connect(); await clients[1].connect(); await clients[2].connect();
    const result = await verifySandboxRecovery({ admin:clients[0], production:clients[1], target:clients[2], receipt:value.receipt });
    if (result?.identityAndSchemaInvariantsVerified !== true || result.tableAclVerified !== true || result.safeToClear !== false) throw new Error('Invalid result');
    await clients[0].end(); await clients[1].end(); await clients[2].end();
    clearTimeout(deadline); process.stdout.write('verified-hold', () => process.exit(0));
  } catch { process.exit(1); }
});

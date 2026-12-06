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
    for (const connectionString of [value.adminUrl,value.productionUrl,target.href]) {
      const client = createPrimaryClientFactory({ connectionString, Client, timeoutMs:30000 })();
      clients.push(client); await client.connect();
    }
    const result = await verifySandboxRecovery({ admin:clients[0], production:clients[1], target:clients[2], receipt:value.receipt });
    if (!result || result.identityAndSchemaInvariantsVerified !== true || result.tableAclVerified !== true || result.safeToClear !== false) throw new Error('Invalid result');
    for (const client of clients) await client.end();
    clearTimeout(deadline); process.stdout.write('verified-hold', () => process.exit(0));
  } catch { process.exit(1); }
});

'use strict';
// The launcher authenticates this checkout and passes credentials via stdin.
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
const { provisionRuntimeLogin } = require('./getprio-sandbox-runtime-login.cjs');
let input = '';
const deadline = setTimeout(() => process.exit(1), 90000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', part => { input += part; if (input.length > 32768) process.exit(1); });
process.stdin.on('error', () => process.exit(1));
process.stdin.on('end', async () => {
  let admin, production;
  try {
    const value = JSON.parse(input);
    admin = createSandboxProvisionClient({ connectionString:value.adminUrl, Client, timeoutMs:30000 });
    production = createPrimaryClientFactory({ connectionString:value.productionUrl, Client, timeoutMs:30000 })();
    await admin.connect(); await production.connect();
    const result = await provisionRuntimeLogin({ admin, production, password:value.loginPassword, runtimeId:value.receipt.runtimeId,
      sandboxClusterFingerprint:value.receipt.sandboxClusterFingerprint,
      productionDatabaseFingerprint:value.receipt.productionDatabaseFingerprint,
      productionRoleFingerprint:value.receipt.productionRoleFingerprint, persistMarker:async()=>true });
    if (result.pendingReview !== true || !/^[1-9]\d*$/.test(result.loginRoleId)) throw new Error('Invalid result');
    await admin.end(); admin = null; await production.end(); production = null;
    clearTimeout(deadline); process.stdout.write(JSON.stringify({ loginRoleId:result.loginRoleId }), () => process.exit(0));
  } catch { try { await admin?.end(); } catch {} try { await production?.end(); } catch {} process.exit(1); }
});

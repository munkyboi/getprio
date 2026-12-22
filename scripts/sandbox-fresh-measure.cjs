'use strict';

// Measurement only. Publication and authentication of credentials, source,
// expected fingerprints and lock ownership are the operator's responsibility.
const { buildSandboxBaseline } = require('../backend/src/services/sandboxBaselineBuilder');
const { buildSandboxAccountBaseline } = require('../backend/src/services/sandboxAccountBaselineBuilder');

async function measureFreshBaselines({ production, sandbox, key, productionDatabaseFingerprint,
  productionRoleFingerprint, keyRoleFingerprint, release } = {}) {
  if (!production || !sandbox || !key || new Set([production, sandbox, key]).size !== 3 ||
      ![productionDatabaseFingerprint, productionRoleFingerprint, keyRoleFingerprint]
        .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
      productionRoleFingerprint === keyRoleFingerprint) throw new Error('Invalid sandbox measurement');
  const baseRaw = await buildSandboxBaseline({ production, sandbox, productionDatabaseFingerprint, productionRoleFingerprint, release });
  const base = JSON.parse(baseRaw);
  const keyRaw = await buildSandboxAccountBaseline({ client: key, base, databaseFingerprint: productionDatabaseFingerprint,
    roleFingerprint: keyRoleFingerprint, release });
  if (Date.now() >= base.expiresAt) throw new Error('Sandbox measurement expired');
  return { base: baseRaw, key: keyRaw };
}

// The isolated sandbox Postgres is reachable to the operator only through its
// authenticated root-only bridge. This function does not establish the bridge
// or authenticate the private configuration; its caller must do both.
async function measureFreshFromConfig(config, { Client, createPrimary, createSandbox, measure = measureFreshBaselines } = {}) {
  const keys = ['productionUrl', 'sandboxUrl', 'keyUrl', 'productionDatabaseFingerprint',
    'productionRoleFingerprint', 'keyRoleFingerprint', 'release'];
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).length !== keys.length ||
      !keys.every(key => Object.hasOwn(config, key)) || typeof Client !== 'function' || typeof createPrimary !== 'function' ||
      typeof createSandbox !== 'function' || typeof measure !== 'function') throw new Error('Invalid sandbox measurement configuration');
  const clients = [];
  try {
    for (const url of [config.productionUrl, config.keyUrl]) {
      const parsed = new URL(url);
      if (!['127.0.0.1', '[::1]'].includes(parsed.hostname) || parsed.port === '55432') throw new Error();
    }
    const production = createPrimary({ connectionString: config.productionUrl, Client })(); clients.push(production);
    const sandbox = createSandbox({ connectionString: config.sandboxUrl, Client }); clients.push(sandbox);
    const key = createPrimary({ connectionString: config.keyUrl, Client })(); clients.push(key);
    for (const client of clients) await client.connect();
    return await measure({ production, sandbox, key, productionDatabaseFingerprint: config.productionDatabaseFingerprint,
      productionRoleFingerprint: config.productionRoleFingerprint,
      keyRoleFingerprint: config.keyRoleFingerprint, release: config.release });
  } catch {
    throw new Error('Sandbox measurement unavailable');
  } finally {
    let cleanupFailed = false;
    for (const client of clients.reverse()) {
      let timer;
      try { await Promise.race([Promise.resolve().then(() => client.end()), new Promise((_, reject) => { timer = setTimeout(reject, 1000); })]); }
      catch { cleanupFailed = true; } finally { clearTimeout(timer); }
    }
    if (cleanupFailed) throw new Error('Sandbox measurement cleanup unavailable');
  }
}

module.exports = { measureFreshBaselines, measureFreshFromConfig };

// A supervising trusted operator must provide private configuration on stdin,
// authenticate the bridge and terminate this entire process group on timeout.
if (require.main === module) {
  let input = ''; let failed = false;
  const deadline = setTimeout(() => { process.stderr.write('Sandbox measurement timed out.\n'); process.exit(1); }, 30000);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    input += chunk;
    if (Buffer.byteLength(input) > 16384) { failed = true; process.stdin.destroy(); }
  });
  process.stdin.on('error', () => { failed = true; });
  process.stdin.on('close', async () => {
    try {
      if (failed) throw new Error();
      const { createRequire } = require('node:module');
      const path = require('node:path');
      const { Client } = createRequire(path.resolve(__dirname, '../backend/package.json'))('pg');
      const { createPrimaryClientFactory } = require('../backend/src/services/sandboxKeyControlPlane');
      const { createSandboxProvisionClient } = require('./sandbox-provision-client.cjs');
      const result = await measureFreshFromConfig(JSON.parse(input), {
        Client, createPrimary: createPrimaryClientFactory, createSandbox: createSandboxProvisionClient
      });
      process.stdout.write(JSON.stringify(result) + '\n');
    } catch { process.stderr.write('Sandbox measurement unavailable.\n'); process.exitCode = 1; }
    finally { clearTimeout(deadline); }
  });
}

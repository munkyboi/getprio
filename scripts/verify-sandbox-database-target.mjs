#!/usr/bin/env node
// Read-only partial gate: host isolation, production access and baseline
// provenance must be verified independently before a deployment is enabled.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { assertSandboxCredentialBoundary } = require('../backend/src/services/sandboxRuntimePolicy');
const { loadSandboxBaseline } = require('../backend/src/services/sandboxBaseline');
const { verifySandboxConnection } = require('../backend/src/services/sandboxPoolIdentity');
const { createPrimaryClientFactory } = require('../backend/src/services/sandboxKeyControlPlane');

export async function verifyTarget({ environment, release, loadBaseline, createClient, verifyConnection }) {
  let client;
  let failed = false;
  try {
    assertSandboxCredentialBoundary(environment);
    if (!/^[a-f0-9]{40}$/.test(release) || typeof environment.DATABASE_URL !== 'string' || !environment.DATABASE_URL ||
        typeof loadBaseline !== 'function' || typeof createClient !== 'function' || typeof verifyConnection !== 'function') throw new Error();
    const before = loadBaseline(release);
    client = createClient(environment.DATABASE_URL);
    await client.connect();
    if (await verifyConnection(client, before) !== true) throw new Error();
    const after = loadBaseline(release);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error();
  } catch { failed = true; }
  if (client) {
    let timer;
    try {
      await Promise.race([Promise.resolve().then(() => client.end()),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), 1000); })]);
    } catch { failed = true; } finally { clearTimeout(timer); }
  }
  if (failed) throw new Error('Sandbox database target verification failed.');
}

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const release = execFileSync('/usr/bin/git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' }, timeout: 5000
  }).trim();
  const { Client } = require('pg');
  await verifyTarget({ environment: process.env, release, loadBaseline: loadSandboxBaseline,
    createClient: (connectionString) => createPrimaryClientFactory({ connectionString, Client })(),
    verifyConnection: verifySandboxConnection });
  console.log('PASS: sandbox database identity and limited role checks. Full isolation remains unverified.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('Sandbox database target verification failed.'); process.exit(1); });
}

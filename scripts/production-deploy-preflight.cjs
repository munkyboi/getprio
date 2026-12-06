'use strict';

const fs = require('node:fs');
const path = require('node:path');

const preservedRoots = [
  'backend/.maintenance-622-d252d5ce/',
  'frontend/.vendor-623-stage/',
];
const generatedRoots = ['frontend/dist-customer/', 'frontend/dist-vendor/'];

function classifyStatus(buffer) {
  const entries = buffer.toString('utf8').split('\0').filter(Boolean);
  const rejected = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const status = entry.slice(0, 2);
    const name = entry.slice(3);
    if (status !== '??' || ![...preservedRoots, ...generatedRoots].some((root) => name.startsWith(root))) {
      rejected.push(entry);
    }
    if (status.includes('R') || status.includes('C')) index += 1;
  }
  return rejected;
}

function assertPreservedRoot(root, relative) {
  const directory = path.join(root, relative.replace(/\/+$/, ''));
  let info;
  try { info = fs.lstatSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.geteuid() || (info.mode & 0o022)) {
    throw new Error(`Unsafe retained recovery directory: ${relative}`);
  }
}

function effectiveEnvironment(inherited, files) {
  const effective = { ...inherited };
  if (inherited.SANDBOX_ISOLATED_RUNTIME === 'true') return effective;
  for (const values of files.slice(0, 2)) {
    for (const [key, value] of Object.entries(values)) if (effective[key] === undefined) effective[key] = value;
  }
  if (!effective.LOCAL_API_PROFILE) Object.assign(effective, files[2], files[3]);
  return effective;
}

function assertLegacyConfig(effective) {
  const dedicated = ['CSRF_SECRET', 'MFA_ENCRYPTION_SECRET', 'MFA_RECOVERY_PEPPER', 'DEVELOPER_API_KEY_PEPPER'];
  if (effective.SANDBOX_ISOLATED_RUNTIME === 'true' || effective.LEGACY_SHARED_SECRET_COMPATIBILITY !== 'true' || dedicated.some((key) => Boolean(effective[key])) || (effective.JWT_SECRET || '').length < 32) {
    throw new Error('Effective production legacy-secret configuration is not compatible; refusing deployment');
  }
}

const protectedOAuthKeys = Object.freeze([
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET',
  'APPLE_CLIENT_ID', 'APPLE_WEB_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY',
]);

function assertOAuthConfigPreserved(before, after) {
  for (const env of [before, after]) {
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('Effective OAuth configuration unavailable');
  }
  for (const key of protectedOAuthKeys) {
    const hadBefore = Object.hasOwn(before, key), hasAfter = Object.hasOwn(after, key);
    if ((hadBefore && typeof before[key] !== 'string') || (hasAfter && typeof after[key] !== 'string') ||
        hadBefore !== hasAfter || (hadBefore && before[key] !== after[key])) {
      throw new Error('Effective OAuth configuration changed; refusing deployment');
    }
  }
}

const allowedPatchKeys = new Set(['CUSTOMER_APP_URL', 'VENDOR_RESOURCE_ACTIVATION_ENABLED', 'VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES', 'BOOKING_SELECTION_V4_ENABLED', 'BOOKING_SELECTION_V4_PRODUCTION_SCOPES', 'BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED', 'BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES', 'PAYMONGO_MODE', 'PAYMONGO_SANDBOX_SECRET_KEY', 'PAYMONGO_SANDBOX_WEBHOOK_SECRET', 'PAYMONGO_LIVE_SECRET_KEY', 'PAYMONGO_LIVE_WEBHOOK_SECRET', 'TURNSTILE_SITE_KEY', 'FCM_PROJECT_ID', 'FCM_CLIENT_EMAIL', 'FCM_PRIVATE_KEY', 'FCM_SANDBOX_PROJECT_ID', 'FCM_SANDBOX_CLIENT_EMAIL', 'FCM_SANDBOX_PRIVATE_KEY', 'DEVELOPER_WEBHOOK_ENCRYPTION_KEY', 'SANDBOX_TESTFLIGHT_PUBLIC_URL', 'PLATFORM_RELEASE_EVIDENCE_SECRET']);

function validatePatch(text) {
  const found = new Set();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=([^\r]*)$/);
    if (!match || !allowedPatchKeys.has(match[1]) || found.has(match[1])) throw new Error('Invalid or unexpected deployment patch entry');
    found.add(match[1]);
  }
  if (found.size !== allowedPatchKeys.size) throw new Error('Incomplete deployment patch');
}

function assertMigrationInventory(repo, applied) {
  if (!repo.length) throw new Error('Target migration inventory is empty');
  if (repo.some((name) => typeof name !== 'string' || name?.trim() !== name || name.length === 0) ||
      applied.some((name) => typeof name !== 'string' || name?.trim() !== name || name.length === 0)) {
    throw new Error('Target database migration status is not verified clean; refusing deployment');
  }
  const expected = new Set(repo);
  const recorded = new Set(applied);
  if (expected.size !== repo.length || recorded.size !== applied.length || repo.some((name) => !recorded.has(name)) || [...recorded].some((name) => !expected.has(name))) {
    throw new Error('Target database migration status is not verified clean; refusing deployment');
  }
}

function assertExplicitDatabaseTarget(databaseUrl, environments) {
  let parsed;
  try { parsed = new URL(databaseUrl); } catch { throw new Error('Database URL must be explicit'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || !parsed.port || !parsed.username || !parsed.pathname || parsed.pathname === '/' || parsed.search || parsed.hash) {
    throw new Error('Database target must explicitly include host, port, user and database without URL options');
  }
  if (environments.some((source) => Object.keys(source).some((key) => /^PG[A-Z0-9_]+$/.test(key)))) throw new Error('PG environment overrides require separate review');
}

async function assertTargetSchema(root, targetSchemaDir, current) {
  if (process.geteuid() === 0) throw new Error('Production schema preflight is not integrated');
  const migrationDir = path.join(targetSchemaDir, 'database/migrations');
  const entries = fs.readdirSync(migrationDir, { withFileTypes: true });
  if (entries.some((entry) => entry.name.endsWith('.sql') && !entry.isFile())) throw new Error('Unsafe migration inventory');
  const repo = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.sql')).map((entry) => entry.name);
  const { Client } = require(require.resolve('pg', { paths: [path.join(root, 'backend')] }));
  const { createDatabasePoolConfig } = require(path.join(root, 'backend/src/config/databaseSsl.js'));
  const config = createDatabasePoolConfig({ connectionString: current.DATABASE_URL, enabled: current.DATABASE_SSL === 'true', ca: current.DATABASE_SSL_CA || '', caFile: current.DATABASE_SSL_CA_FILE || '' });
  const client = new Client({ ...config, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const exists = await client.query("SELECT to_regclass('public.schema_migrations') AS name");
    if (!exists.rows[0]?.name) throw new Error('Migration history is missing');
    const result = await client.query('SELECT filename FROM public.schema_migrations ORDER BY filename');
    assertMigrationInventory(repo, result.rows.map((row) => row.filename));
    await client.query('ROLLBACK');
  } finally { await client.end(); }
}

if (require.main === module) {
  console.error('Production preflight is not integrated; deployment remains held');
  process.exitCode = 1;
}
module.exports = { classifyStatus, assertPreservedRoot, effectiveEnvironment, assertLegacyConfig, assertOAuthConfigPreserved, protectedOAuthKeys, validatePatch, allowedPatchKeys, assertMigrationInventory, assertTargetSchema, assertExplicitDatabaseTarget };

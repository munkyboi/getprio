'use strict';

const { execFileSync } = require('node:child_process');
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

const sensitiveKeys = ['JWT_SECRET', 'LEGACY_SHARED_SECRET_COMPATIBILITY', 'CSRF_SECRET', 'MFA_ENCRYPTION_SECRET', 'MFA_RECOVERY_PEPPER', 'DEVELOPER_API_KEY_PEPPER', 'LOCAL_API_PROFILE', 'DATABASE_URL', 'DATABASE_SSL', 'DATABASE_SSL_CA', 'DATABASE_SSL_CA_FILE', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET', 'APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'];

function effectiveEnvironment(inherited, files) {
  const effective = { ...inherited };
  for (const values of files.slice(0, 2)) {
    for (const [key, value] of Object.entries(values)) if (effective[key] === undefined) effective[key] = value;
  }
  if (!effective.LOCAL_API_PROFILE) Object.assign(effective, files[2], files[3]);
  return effective;
}

function assertLegacyConfig(effective) {
  const dedicated = ['CSRF_SECRET', 'MFA_ENCRYPTION_SECRET', 'MFA_RECOVERY_PEPPER', 'DEVELOPER_API_KEY_PEPPER'];
  if (effective.LEGACY_SHARED_SECRET_COMPATIBILITY !== 'true' || dedicated.some((key) => Boolean(effective[key])) || (effective.JWT_SECRET || '').length < 32) {
    throw new Error('Effective production legacy-secret configuration is not compatible; refusing deployment');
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

function assertRuntimeConfig(root, patchFile) {
  const processes = JSON.parse(execFileSync('pm2', ['jlist'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const matches = processes.filter((item) => item.name === 'getprio-api' && item.pm2_env?.status === 'online');
  if (matches.length !== 1 || !Number.isInteger(matches[0].pid) || matches[0].pid <= 0) throw new Error('Expected one online production API process');
  const meta = matches[0].pm2_env;
  const inherited = meta.env || meta;
  const environ = Object.fromEntries(fs.readFileSync(`/proc/${matches[0].pid}/environ`).toString().split('\0').filter(Boolean).map((line) => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
  if (sensitiveKeys.some((key) => (inherited[key] || '') !== (environ[key] || ''))) throw new Error('Production runtime environment disagrees with PM2 metadata');
  const dotenv = require(require.resolve('dotenv', { paths: [path.join(root, 'backend')] }));
  const files = ['.env', 'backend/.env', '.env.local', 'backend/.env.local'].map((name) => {
    try { return dotenv.parse(fs.readFileSync(path.join(root, name))); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  });
  const current = effectiveEnvironment(inherited, files);
  assertLegacyConfig(current);
  // The remote deployment shell exports raw dotenv entries before PM2
  // --update-env. Predict that same environment and reject any change to
  // protected values, including overrides from the deployment shell.
  const patchText = fs.readFileSync(patchFile, 'utf8');
  validatePatch(patchText);
  const patch = dotenv.parse(patchText);
  if (sensitiveKeys.some((key) => Object.hasOwn(patch, key))) throw new Error('Deployment patch changes a protected runtime setting');
  const shell = { ...process.env };
  let rootText = '';
  try { rootText = fs.readFileSync(path.join(root, '.env'), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const line of rootText.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const match = line.match(/^\s*([^=]+?)\s*=(.*)$/);
    if (!match) throw new Error('Invalid production dotenv entry');
    const key = match[1].trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid production dotenv name');
    if (shell[key] === undefined) shell[key] = match[2];
  }
  const projected = effectiveEnvironment({ ...inherited, ...shell }, files);
  assertLegacyConfig(projected);
  if (sensitiveKeys.some((key) => (current[key] || '') !== (projected[key] || ''))) throw new Error('Restart would change a protected runtime setting');
  return current;
}

function assertMigrationInventory(repo, applied) {
  if (!repo.length) throw new Error('Target migration inventory is empty');
  const expected = new Set(repo);
  const recorded = new Set(applied.map((name) => name.trim()));
  if (repo.some((name) => !recorded.has(name)) || [...recorded].some((name) => !expected.has(name))) {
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
    const result = await client.query('SELECT TRIM(filename) AS filename FROM public.schema_migrations ORDER BY TRIM(filename)');
    assertMigrationInventory(repo, result.rows.map((row) => row.filename));
    await client.query('ROLLBACK');
  } finally { await client.end(); }
}

async function main(root, patchFile, targetSchemaDir) {
  if (!root || !path.isAbsolute(root)) throw new Error('Absolute application directory required');
  for (const relative of preservedRoots) assertPreservedRoot(root, relative);
  if (!patchFile || !path.isAbsolute(patchFile)) throw new Error('Absolute deployment patch required');
  const current = assertRuntimeConfig(root, patchFile);
  const result = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (classifyStatus(result).length) throw new Error('Unexpected checkout drift; deployment stopped before configuration changes');
  if (!targetSchemaDir || !path.isAbsolute(targetSchemaDir) || !current.DATABASE_URL) throw new Error('Target migration inventory and database configuration required');
  assertExplicitDatabaseTarget(current.DATABASE_URL, [process.env, current]);
  await assertTargetSchema(root, targetSchemaDir, current);
}

if (require.main === module) {
  console.error('Production preflight is not integrated; deployment remains held');
  process.exitCode = 1;
}
module.exports = { main, classifyStatus, assertPreservedRoot, effectiveEnvironment, assertLegacyConfig, validatePatch, allowedPatchKeys, assertMigrationInventory, assertTargetSchema, assertExplicitDatabaseTarget };

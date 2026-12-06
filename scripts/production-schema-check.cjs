'use strict';

// Unmounted read-only child. A trusted launcher must supply a protected baseline,
// verify the executable/dependency closure, and start Node with a minimal env.
const fs = require('node:fs');
const path = require('node:path');
const { assertMigrationInventory, assertExplicitDatabaseTarget } = require('./production-deploy-preflight.cjs');
const ROOT = '/var/www/getprio';
const BACKEND = ROOT + '/backend';
const IDENTITY_SQL = `SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
  d.oid::text AS database_id, r.oid::text AS role_id
  FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname = CURRENT_USER
  WHERE d.datname = pg_catalog.current_database() AND CURRENT_USER = SESSION_USER`;
const TABLE_SQL = `SELECT c.relkind, c.relpersistence, c.relrowsecurity, a.atttypid::text AS type_id,
  EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid) AS has_children
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
  WHERE n.nspname = 'public' AND c.relname = 'schema_migrations' AND a.attname = 'filename'
    AND a.attnum > 0 AND NOT a.attisdropped`;
const decimal = (value) => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const exactKeys = (object, keys) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));

function parseRequest(raw, environ = process.env) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 65536) throw new Error('invalid request');
  const request = JSON.parse(raw);
  if (!exactKeys(request, ['database', 'expected', 'id']) || JSON.stringify(request) !== raw) throw new Error('invalid request');
  if (!/^[a-f0-9]{24}$/.test(request.id || '') || !request.database || !request.expected ||
      !exactKeys(request.database, ['ca', 'caFile', 'ssl', 'url']) ||
      !exactKeys(request.expected, ['clusterId', 'databaseId', 'roleId']) ||
      !Object.values(request.database).every((value) => typeof value === 'string') ||
      !Object.values(request.expected).every(decimal) || !['true', 'false'].includes(request.database.ssl)) throw new Error('invalid request');
  assertExplicitDatabaseTarget(request.database.url, [environ]);
  if (Object.keys(environ).some((name) => name === 'NODE_OPTIONS' || name === 'NODE_PATH' || name.startsWith('LD_') || name.startsWith('DYLD_'))) throw new Error('unsafe environment');
  return request;
}

function trustedDirectory(directory) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022) || fs.realpathSync(directory) !== directory) throw new Error('untrusted stage');
}

function migrationNames(id) {
  const stage = path.join(BACKEND, '.release-schema.' + id);
  for (const directory of ['/', '/var', '/var/www', ROOT, BACKEND, stage, path.join(stage, 'database'), path.join(stage, 'database/migrations')]) trustedDirectory(directory);
  const directory = path.join(stage, 'database/migrations');
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const names = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.sql')) continue;
    const info = fs.lstatSync(path.join(directory, entry.name));
    if (!entry.isFile() || !info.isFile() || info.isSymbolicLink() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o022)) throw new Error('untrusted migration');
    names.push(entry.name);
  }
  return names;
}

async function verifyConnection(client, expected, inventory) {
  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query('SET LOCAL search_path = pg_catalog');
    const identity = await client.query(IDENTITY_SQL);
    if (identity.rows.length !== 1 || identity.rows[0].cluster_id !== expected.clusterId ||
        identity.rows[0].database_id !== expected.databaseId || identity.rows[0].role_id !== expected.roleId) throw new Error('identity mismatch');
    const table = await client.query(TABLE_SQL);
    const row = table.rows[0];
    if (table.rows.length !== 1 || row.relkind !== 'r' || row.relpersistence !== 'p' || row.relrowsecurity !== false || row.has_children !== false || !['25', '1043'].includes(row.type_id)) throw new Error('ledger unavailable');
    const result = await client.query('SELECT filename FROM ONLY public.schema_migrations ORDER BY filename');
    assertMigrationInventory(inventory, result.rows.map((item) => item.filename));
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
}

async function run(raw) {
  if (typeof process.geteuid !== 'function' || process.geteuid() === 0) throw new Error('nonroot required');
  const request = parseRequest(raw);
  const inventory = migrationNames(request.id);
  const { Client } = require(require.resolve('pg', { paths: [BACKEND] }));
  const { createDatabasePoolConfig } = require(path.join(BACKEND, 'src/config/databaseSsl.js'));
  const db = request.database;
  const config = createDatabasePoolConfig({ connectionString: db.url, enabled: db.ssl === 'true', ca: db.ca, caFile: db.caFile });
  const client = new Client({ ...config, connectionTimeoutMillis: 5000, query_timeout: 5000, statement_timeout: 5000, idle_in_transaction_session_timeout: 5000 });
  await verifyConnection(client, request.expected, inventory);
}

if (require.main === module) {
  let done = false;
  const finish = (ok) => { if (!done) { done = true; process.stdout.write(ok ? 'OK\n' : 'HOLD\n'); } };
  const watchdog = setTimeout(() => { finish(false); process.exit(1); }, 15000);
  watchdog.unref(); // Do not prolong a clean exit, but bound lingering handles after errors.
  (async () => {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk.toString('utf8');
      if (Buffer.byteLength(raw) > 65536) throw new Error('request too large');
    }
    await run(raw);
    finish(true);
    clearTimeout(watchdog);
  })().catch(() => { finish(false); process.exitCode = 1; });
}
module.exports = { parseRequest, verifyConnection };

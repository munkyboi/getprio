'use strict';

// Invoke only from an authenticated, root-owned launcher holding the production
// writer lock. The existing root-owned runtime is the initial trust anchor;
// this does not establish independent package provenance. Freeze other writers.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ROOT = '/var/www/getprio';
const LOCK = '/root/getprio-runtime-lock';
const decimal = (value) => typeof value === 'string' && /^[1-9]\d*$/.test(value);

function writeOrVerify(directory, name, data, owner = 0) {
  const parent = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(parent);
    if (stat.uid !== owner || (stat.mode & 0o777) !== 0o700) throw new Error('Unsafe baseline directory');
    const filename = `/proc/self/fd/${parent}/${name}`;
    let file;
    try { file = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const info = fs.fstatSync(existing);
        if (!info.isFile() || info.uid !== owner || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size !== Buffer.byteLength(data) || fs.readFileSync(existing, 'utf8') !== data) throw new Error('Existing baseline differs');
        fs.fsyncSync(existing);
      }
      finally { fs.closeSync(existing); }
      fs.fsyncSync(parent);
      return;
    }
    try { fs.fchmodSync(file, 0o600); fs.writeFileSync(file, data); fs.fsyncSync(file); } finally { fs.closeSync(file); }
    fs.fsyncSync(parent);
  } finally { fs.closeSync(parent); }
}

function validateDatabaseUrl(value) {
  const target = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || (target.port && target.port !== '5432') || target.search || target.hash) throw new Error('Local database required');
}

async function measureDatabase(effective) {
  validateDatabaseUrl(effective.DATABASE_URL);
  const { Client } = require(path.join(ROOT, 'node_modules/pg'));
  const { createDatabasePoolConfig } = require(path.join(ROOT, 'backend/src/config/databaseSsl.js'));
  const config = createDatabasePoolConfig({ connectionString: effective.DATABASE_URL, enabled: effective.DATABASE_SSL === 'true', ca: effective.DATABASE_SSL_CA || '', caFile: effective.DATABASE_SSL_CA_FILE || '' });
  const client = new Client({ ...config, connectionTimeoutMillis: 5000, query_timeout: 5000, statement_timeout: 5000 });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const result = await client.query(`SELECT (pg_catalog.pg_control_system()).system_identifier::text AS "clusterId", d.oid::text AS "databaseId", r.oid::text AS "roleId", d.datname, r.rolname FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname = CURRENT_USER WHERE d.datname = current_database() AND CURRENT_USER = SESSION_USER`);
    if (result.rows.length !== 1) throw new Error('Database identity unavailable');
    const row = result.rows[0];
    const admin = spawnSync('/usr/sbin/runuser', ['-u', 'postgres', '--', '/usr/bin/psql', '-XAt', '-d', 'postgres', '-c', "SELECT json_build_object('clusterId',(pg_catalog.pg_control_system()).system_identifier::text,'databases',(SELECT json_object_agg(datname,oid::text) FROM pg_catalog.pg_database),'roles',(SELECT json_object_agg(rolname,oid::text) FROM pg_catalog.pg_roles))"], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] });
    if (admin.status !== 0 || admin.error || admin.signal) throw new Error('Administrative database identity unavailable');
    const verified = JSON.parse(admin.stdout);
    if (row.clusterId !== verified.clusterId || row.databaseId !== verified.databases[row.datname] || row.roleId !== verified.roles[row.rolname] || ![row.clusterId, row.databaseId, row.roleId].every(decimal)) throw new Error('Database identity mismatch');
    await client.query('ROLLBACK');
    return { clusterId: row.clusterId, databaseId: row.databaseId, roleId: row.roleId };
  } finally { await client.end().catch(() => {}); }
}

async function initialize(lockFd, deps) {
  deps.verifyBoundary(lockFd);
  const first = deps.inventory();
  const db = await deps.database();
  deps.verifyBoundary(lockFd);
  const second = deps.inventory();
  if (JSON.stringify(first) !== JSON.stringify(second)) throw new Error('Runtime changed during initialization');
  if (!db || ![db.clusterId, db.databaseId, db.roleId].every(decimal) || Object.keys(db).length !== 3) throw new Error('Invalid database identity');
  deps.write('production-runtime-baseline.json', JSON.stringify(first));
  deps.verifyBoundary(lockFd);
  deps.write('production-database-baseline.json', JSON.stringify(db));
  deps.verifyBoundary(lockFd);
}

async function run(lockFd) {
  const command = require('./production-release-command.cjs');
  const launcher = require('./production-release-launcher.cjs');
  const closure = require('./production-runtime-closure.cjs');
  const parse = require(path.join(ROOT, 'node_modules/dotenv')).parse;
  command.verifyBoundary(lockFd);
  const source = command.protectedOldCommit();
  command.verifyLiveSource(lockFd, require('node:crypto').randomBytes(12).toString('hex'), source, source);
  const workspaces = ['backend', 'developer-portal', 'frontend', 'platform-dashboard'].map((name) => path.join(ROOT, name));
  return initialize(lockFd, { verifyBoundary: command.verifyBoundary, inventory: () => closure.inventory(command.fixedRoots(), 0, workspaces), database: () => measureDatabase(launcher.captureCurrentEnvironment(ROOT, parse)), write: (name, data) => writeOrVerify(LOCK, name, data) });
}

// The caller must authenticate this script, installed modules and interpreter,
// hold the writer lock, and freeze other writers before invocation.
if (require.main === module) {
  const fd = Number(process.env.GETPRIO_RUNTIME_LOCK_FD);
  if (process.argv.length !== 2 || !Number.isSafeInteger(fd) || fd < 3 || fd > 1024) {
    console.error('Protected baseline initialization unavailable; retain pending state'); process.exitCode = 1;
  } else {
    run(fd).then(() => process.stdout.write('Baselines verified\n')).catch(() => { console.error('Protected baseline initialization unavailable; retain pending state'); process.exitCode = 1; });
  }
}
module.exports = { writeOrVerify, validateDatabaseUrl, measureDatabase, initialize, run };

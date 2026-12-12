"use strict";
// New-only database provisioning core. This module has no CLI and is never
// invoked by a deployment workflow. A trusted fixed-path operator must hold
// the shared writer lock, authenticate the production fingerprints and SQL
// checkout, persist an operation marker, and preserve all partial state.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { orderedMigrationFiles } = require('./helpers/migration-order.cjs');
const ROOT = path.resolve(__dirname, '..');
const OWNER = 'getprio_sandbox_owner', RUNTIME = 'getprio_sandbox_runtime', DATABASE = 'getprio_sandbox';
const fingerprint = (cluster, oid) => createHash('sha256').update(`${cluster}:${oid}`).digest('hex');
const single = (result) => { if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) throw new Error(); return result.rows[0]; };
const numeric = (value) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const IDENTITY = `SELECT (pg_control_system()).system_identifier::text AS cluster_id,
 d.oid::text AS database_id, current_database() AS database_name, pg_is_in_recovery() AS replica
 FROM pg_database d WHERE d.datname=current_database()`;
function identity(result, name) {
  const row = single(result);
  if (!numeric(row.cluster_id) || !numeric(row.database_id) || row.database_name !== name || row.replica !== false) throw new Error();
  return row;
}
function schemaFiles() {
  return [path.join(ROOT, 'database/init.sql'), ...orderedMigrationFiles(path.join(ROOT, 'database/migrations')),
    path.join(ROOT, 'database/sandbox/identity-projection.sql'), path.join(ROOT, 'database/sandbox/empty-fk-bootstrap.sql')];
}
async function validateClusterAndRoles({ admin, production, prod, clusterMode, sandboxClusterFingerprint, productionRoleFingerprint }) {
  const adminIdentity = identity(await admin.query(IDENTITY), 'postgres');
  const same = adminIdentity.cluster_id === prod.cluster_id;
  if (clusterMode === 'same' ? !same || adminIdentity.database_id === prod.database_id
    : same || createHash('sha256').update(adminIdentity.cluster_id).digest('hex') !== sandboxClusterFingerprint) {
    throw new Error('Sandbox cluster identity mismatch');
  }
  const roles = await production.query('SELECT oid::text AS id FROM pg_roles');
  if (!roles || !Array.isArray(roles.rows)) throw new Error('Production roles unavailable');
  const matching = roles.rows.filter((row) => numeric(row.id) && fingerprint(prod.cluster_id, row.id) === productionRoleFingerprint);
  if (matching.length !== 1) throw new Error('Production role identity mismatch');
  if (clusterMode === 'separate') {
    const collision = single(await production.query('SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ANY($1::text[])) AS roles', [[OWNER, RUNTIME]]));
    if (collision.roles !== false) throw new Error('Production role collision');
  }
  return { adminIdentity, productionRoleId: matching[0].id };
}

async function verifySameClusterRoles(production, roleId) {
  const roleSafety = single(await production.query(`SELECT has_database_privilege($1, current_database(), 'CONNECT') AS prod_connect,
      pg_has_role($1, $2::oid, 'MEMBER') AS production_member,
      has_database_privilege($3, current_database(), 'CONNECT') AS owner_prod_connect,
      pg_has_role($3, $2::oid, 'MEMBER') AS owner_production_member`, [RUNTIME, roleId, OWNER]));
  if (['prod_connect', 'production_member', 'owner_prod_connect', 'owner_production_member'].some((key) => roleSafety[key] !== false)) throw new Error('Production role access unsafe');
}
async function applySchema(target, files, sql, checkTarget) {
  await checkTarget(); await target.query(`SET ROLE ${OWNER}`);
  for (let i = 0; i < sql.length; i++) {
    await checkTarget();
    if (i === sql.length - 2) await target.query("SET getprio.sandbox_identity_projection = 'enabled'");
    await target.query(sql[i]);
    if (i > 0 && i < sql.length - 2) await target.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [path.basename(files[i])]);
  }
  await checkTarget(); await target.query('RESET ROLE');
}
async function provisionSandbox({ admin, production, connectTarget, persistMarker, productionDatabaseFingerprint, productionRoleFingerprint, clusterMode = 'same', sandboxClusterFingerprint } = {}) {
  let target; let completed = false; let failed = false;
  try {
    if (!admin || typeof admin.query !== 'function' || !production || typeof production.query !== 'function' || admin === production ||
        typeof connectTarget !== 'function' || typeof persistMarker !== 'function' ||
        !/^[a-f0-9]{64}$/.test(productionDatabaseFingerprint) || !/^[a-f0-9]{64}$/.test(productionRoleFingerprint) ||
        !['same', 'separate'].includes(clusterMode) || (clusterMode === 'separate' && !/^[a-f0-9]{64}$/.test(sandboxClusterFingerprint))) throw new Error('Invalid provisioning request');
    // Resolve all source SQL before the first DDL. Caller must verify the full
    // checkout and SQL bytes under the same writer freeze before invocation.
    const files = schemaFiles(); const sql = files.map((file) => fs.readFileSync(file, 'utf8'));
    const prod = single(await production.query(IDENTITY));
    if (!numeric(prod.cluster_id) || !numeric(prod.database_id) || typeof prod.database_name !== 'string' || !prod.database_name || prod.replica !== false ||
        fingerprint(prod.cluster_id, prod.database_id) !== productionDatabaseFingerprint) throw new Error();
    const { adminIdentity, productionRoleId } = await validateClusterAndRoles({ admin, production, prod, clusterMode, sandboxClusterFingerprint, productionRoleFingerprint });
    const existing = single(await admin.query(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ANY($1::text[])) AS roles,
      EXISTS (SELECT 1 FROM pg_database WHERE datname = $2) AS database`, [[OWNER, RUNTIME], DATABASE]));
    if (existing.roles !== false || existing.database !== false || await persistMarker() !== true) throw new Error();
    const checkAdmin = async () => {
      const now = identity(await admin.query(IDENTITY), 'postgres');
      if (now.cluster_id !== adminIdentity.cluster_id || now.database_id !== adminIdentity.database_id) throw new Error();
    };
    await checkAdmin(); await admin.query(`CREATE ROLE ${OWNER} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    await checkAdmin(); await admin.query(`CREATE ROLE ${RUNTIME} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    if (clusterMode === 'same') await verifySameClusterRoles(production, productionRoleId);
    await checkAdmin(); await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
    await checkAdmin(); await admin.query(`REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC`);
    await checkAdmin(); await admin.query(`GRANT CONNECT ON DATABASE ${DATABASE} TO ${RUNTIME}`);
    target = await connectTarget(DATABASE);
    if (!target || typeof target.query !== 'function' || typeof target.end !== 'function') throw new Error();
    const targetIdentity = identity(await target.query(IDENTITY), DATABASE);
    if (targetIdentity.cluster_id !== adminIdentity.cluster_id ||
        (targetIdentity.cluster_id === prod.cluster_id && targetIdentity.database_id === prod.database_id)) throw new Error('Sandbox target identity mismatch');
    // The cluster is authenticated on this dedicated connection before SET
    // ROLE; the restricted owner may not execute pg_control_system().
    const checkTarget = async () => {
      const now = single(await target.query(`SELECT d.oid::text AS database_id, current_database() AS database_name,
        pg_is_in_recovery() AS replica FROM pg_database d WHERE d.datname=current_database()`));
      if (now.database_id !== targetIdentity.database_id || now.database_name !== DATABASE || now.replica !== false) throw new Error();
    };
    await applySchema(target, files, sql, checkTarget);
    await checkTarget(); await target.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO ${RUNTIME};
      GRANT SELECT, INSERT, UPDATE ON developer_api_profiles, developer_api_queues, developer_api_tickets, developer_api_operations,
        developer_sandbox_daily_allowances, security_rate_limit_buckets TO ${RUNTIME};
      GRANT SELECT, INSERT ON developer_api_ticket_events TO ${RUNTIME};
      GRANT USAGE ON SEQUENCE developer_api_ticket_events_id_seq TO ${RUNTIME};
      GRANT SELECT ON developer_project_rate_limits TO ${RUNTIME};
      GRANT SELECT (id, email, is_sandbox_test_account, sandbox_test_account_expires_at) ON users TO ${RUNTIME};
      GRANT SELECT (user_id, developer_project_id, status) ON developer_project_test_accounts TO ${RUNTIME};
      GRANT SELECT, INSERT ON sandbox_project_identity, sandbox_actor_identity, sandbox_authorization_projection TO ${RUNTIME};
      GRANT UPDATE (last_seen_at) ON sandbox_authorization_projection TO ${RUNTIME};
      GRANT EXECUTE ON FUNCTION pg_control_system() TO ${RUNTIME}`);
    // The marker is deliberately never removed here. Independent verification,
    // credentials, LOGIN and control-plane setup remain separate gated steps.
    completed = true;
  } catch { failed = true; }
  if (target) {
    let timer;
    try { await Promise.race([Promise.resolve().then(() => target.end()), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), 1000); })]); }
    catch { failed = true; } finally { clearTimeout(timer); }
  }
  if (failed || !completed) throw new Error('Sandbox provisioning failed; retain state for review.');
  return { pendingReview: true };
}
module.exports = { provisionSandbox };

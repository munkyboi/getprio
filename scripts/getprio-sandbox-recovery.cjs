'use strict';
// Read-only verification component. The caller must authenticate the receipt,
// hold the host lock and writer freeze, pin these source bytes, and preserve the
// pending marker on every error. This module never removes a marker.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { orderedMigrationFiles } = require('./helpers/migration-order.cjs');
const ROOT = path.resolve(__dirname, '..');
const one = (r) => {
  if (!r || !Array.isArray(r.rows) || r.rows.length !== 1) throw new Error('Invalid recovery evidence');
  return r.rows[0];
};
const fp = (cluster, oid) => createHash('sha256').update(`${cluster}:${oid}`).digest('hex');
const ident = `SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster,
 d.oid::text AS db, d.datdba::text AS owner, current_database() AS name, pg_is_in_recovery() AS replica
 FROM pg_catalog.pg_database d WHERE d.datname=current_database()`;
const readOnlySchema = () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts/db-verify-schema.sh'), 'utf8');
  const match = script.match(/run_psql -v ON_ERROR_STOP=1 <<'SQL'\n([\s\S]*?)\nSQL\n/);
  if (!match) throw new Error('Invalid recovery evidence');
  return match[1];
};
function validateReceipt(receipt) {
    const separate = receipt?.version === 2;
    const expected = [ ...(separate ? ['sandboxClusterId','productionClusterId'] : ['clusterId']), 'sandboxId','ownerId','runtimeId','productionId','productionRoleId'];
    if (!receipt || (receipt.version !== undefined && ![1,2].includes(receipt.version)) || expected.some(k => typeof receipt[k] !== 'string' || !/^[1-9]\d*$/.test(receipt[k])) ||
        !/^[a-f0-9]{64}$/.test(receipt.productionDatabaseFingerprint) || !/^[a-f0-9]{64}$/.test(receipt.productionRoleFingerprint)) throw new Error('Invalid recovery evidence');
    if (separate && (!/^[a-f0-9]{64}$/.test(receipt.sandboxClusterFingerprint) ||
        createHash('sha256').update(receipt.sandboxClusterId).digest('hex') !== receipt.sandboxClusterFingerprint ||
        receipt.sandboxClusterId === receipt.productionClusterId)) throw new Error('Invalid recovery evidence');
    return separate;
}
function validateIdentities(ai, pi, ti, receipt, separate) {
    const sandboxCluster = separate ? receipt.sandboxClusterId : receipt.clusterId;
    const productionCluster = separate ? receipt.productionClusterId : receipt.clusterId;
    if ([ai,pi,ti].some(x => x.replica !== false) || ai.cluster !== sandboxCluster || ti.cluster !== sandboxCluster || pi.cluster !== productionCluster || ai.name !== 'postgres' ||
        ti.name !== 'getprio_sandbox' || ti.db !== receipt.sandboxId || ti.owner !== receipt.ownerId || pi.db !== receipt.productionId ||
        (!separate && (ai.db === pi.db || ti.db === pi.db)) || fp(pi.cluster,pi.db) !== receipt.productionDatabaseFingerprint ||
        fp(pi.cluster,receipt.productionRoleId) !== receipt.productionRoleFingerprint) throw new Error('Invalid recovery evidence');
}
async function validateRoles(admin, production, pi, receipt, separate) {
    const roles=one(await admin.query(separate ? `SELECT
      (SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname='getprio_sandbox_owner' AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) AS owner,
      (SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname='getprio_sandbox_runtime' AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) AS runtime` : `SELECT
      (SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname='getprio_sandbox_owner' AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) AS owner,
      (SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname='getprio_sandbox_runtime' AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) AS runtime,
      has_database_privilege('getprio_sandbox_owner', $1, 'CONNECT') AS owner_prod_connect,
      has_database_privilege('getprio_sandbox_runtime', $1, 'CONNECT') AS runtime_prod_connect,
      pg_has_role('getprio_sandbox_owner', $2::oid, 'MEMBER') AS owner_prod_member,
      pg_has_role('getprio_sandbox_runtime', $2::oid, 'MEMBER') AS runtime_prod_member`, separate ? [] : [pi.name,receipt.productionRoleId]));
    if (roles.owner !== receipt.ownerId || roles.runtime !== receipt.runtimeId ||
        (!separate && ['owner_prod_connect','runtime_prod_connect','owner_prod_member','runtime_prod_member'].some(k=>roles[k]!==false))) throw new Error('Invalid recovery evidence');
    if (separate) {
      const productionRoles = one(await production.query(`SELECT
        EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE oid=$1::oid) AS production_role,
        EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=ANY($2::text[])) AS sandbox_roles`,
      [receipt.productionRoleId,['getprio_sandbox_owner','getprio_sandbox_runtime']]));
      if (productionRoles.production_role !== true || productionRoles.sandbox_roles !== false) throw new Error('Invalid recovery evidence');
    }
}
async function verifySandboxRecovery({ admin, production, target, receipt }) {
  try {
    const separate = validateReceipt(receipt);
    const [a,p,t] = await Promise.all([admin.query(ident), production.query(ident), target.query(ident)]);
    const ai=one(a), pi=one(p), ti=one(t);
    validateIdentities(ai, pi, ti, receipt, separate);
    await validateRoles(admin, production, pi, receipt, separate);
    const memberships=await admin.query(`SELECT member::text FROM pg_catalog.pg_auth_members WHERE member=ANY($1::oid[])`, [[receipt.ownerId,receipt.runtimeId]]);
    if (!memberships || !Array.isArray(memberships.rows) || memberships.rows.length) throw new Error('Invalid recovery evidence');
    const boundary=one(await target.query(`SELECT
      pg_catalog.has_database_privilege($1::oid,current_database(),'CONNECT') AS connect,
      pg_catalog.has_database_privilege($1::oid,current_database(),'CREATE') AS db_create,
      pg_catalog.has_database_privilege($1::oid,current_database(),'TEMPORARY') AS db_temp,
      pg_catalog.has_schema_privilege($1::oid,'public','USAGE') AS schema_usage,
      pg_catalog.has_schema_privilege($1::oid,'public','CREATE') AS schema_create,
      EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname NOT IN ('public','pg_catalog','information_schema')
        AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%'
        AND (pg_catalog.has_schema_privilege($1::oid,n.oid,'USAGE') OR pg_catalog.has_schema_privilege($1::oid,n.oid,'CREATE'))) AS other_schema`,[receipt.runtimeId]));
    if (boundary.connect !== true || boundary.schema_usage !== true || ['db_create','db_temp','schema_create','other_schema'].some(k=>boundary[k]!==false)) throw new Error('Invalid recovery evidence');
    const acl=await target.query(`SELECT c.relname AS name, p.privilege AS privilege
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) p(privilege)
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
        AND pg_catalog.has_table_privilege($1::oid,c.oid,p.privilege)
      ORDER BY c.relname,p.privilege`,[receipt.runtimeId]);
    const grantMap={developer_api_profiles:['INSERT','SELECT','UPDATE'],developer_api_queues:['INSERT','SELECT','UPDATE'],
      developer_api_tickets:['INSERT','SELECT','UPDATE'],developer_api_operations:['INSERT','SELECT','UPDATE'],
      developer_sandbox_daily_allowances:['INSERT','SELECT','UPDATE'],security_rate_limit_buckets:['INSERT','SELECT','UPDATE'],
      developer_api_ticket_events:['INSERT','SELECT'],developer_project_rate_limits:['SELECT'],
      sandbox_project_identity:['INSERT','SELECT'],sandbox_actor_identity:['INSERT','SELECT'],sandbox_authorization_projection:['INSERT','SELECT']};
    const expectedAcl=Object.entries(grantMap).flatMap(([name,values])=>values.map(privilege=>`${name}:${privilege}`)).sort((a,b)=>a.localeCompare(b,'en'));
    if (!acl || !Array.isArray(acl.rows) || JSON.stringify(acl.rows.map(x=>`${x.name}:${x.privilege}`).sort((a,b)=>a.localeCompare(b,'en'))) !== JSON.stringify(expectedAcl)) throw new Error('Invalid recovery evidence');
    const columns=await target.query(`SELECT c.relname AS name,a.attname AS column_name,p.privilege AS privilege
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('REFERENCES')) p(privilege)
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') AND NOT pg_catalog.has_table_privilege($1::oid,c.oid,p.privilege)
        AND pg_catalog.has_column_privilege($1::oid,c.oid,a.attnum,p.privilege)
      ORDER BY c.relname,a.attname,p.privilege`,[receipt.runtimeId]);
    const columnAcl=['users:id:SELECT','users:email:SELECT','users:is_sandbox_test_account:SELECT','users:sandbox_test_account_expires_at:SELECT',
      'developer_project_test_accounts:user_id:SELECT','developer_project_test_accounts:developer_project_id:SELECT','developer_project_test_accounts:status:SELECT',
      'sandbox_authorization_projection:last_seen_at:UPDATE'].sort((a,b)=>a.localeCompare(b,'en'));
    if (!columns || !Array.isArray(columns.rows) || JSON.stringify(columns.rows.map(x=>`${x.name}:${x.column_name}:${x.privilege}`).sort((a,b)=>a.localeCompare(b,'en'))) !== JSON.stringify(columnAcl)) throw new Error('Invalid recovery evidence');
    const sequences=await target.query(`SELECT c.relname AS name,p.privilege AS privilege
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN (VALUES ('USAGE'),('SELECT'),('UPDATE')) p(privilege)
      WHERE n.nspname='public' AND c.relkind='S' AND pg_catalog.has_sequence_privilege($1::oid,c.oid,p.privilege)`,[receipt.runtimeId]);
    if (!sequences || !Array.isArray(sequences.rows) || JSON.stringify(sequences.rows.map(x=>`${x.name}:${x.privilege}`).sort((a,b)=>a.localeCompare(b,'en'))) !== JSON.stringify(['developer_api_ticket_events_id_seq:USAGE'])) throw new Error('Invalid recovery evidence');
    const functions=one(await target.query(`SELECT
      pg_catalog.has_function_privilege($1::oid,'pg_catalog.pg_control_system()','EXECUTE') AS control,
      EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='pg_catalog' AND p.proname=ANY(ARRAY['pg_read_file','pg_read_binary_file','pg_ls_dir','pg_stat_file','lo_import','lo_export','pg_reload_conf','pg_rotate_logfile','pg_create_restore_point','pg_switch_wal','pg_backup_start','pg_backup_stop','pg_promote'])
          AND pg_catalog.has_function_privilege($1::oid,p.oid,'EXECUTE')) AS dangerous`,[receipt.runtimeId]));
    if (functions.control !== true || functions.dangerous !== false) throw new Error('Invalid recovery evidence');
    const ledger=await target.query('SELECT filename FROM public.schema_migrations ORDER BY filename');
    const expectedMigrations=orderedMigrationFiles(path.join(ROOT,'database/migrations')).map(x=>path.basename(x)).sort((a,b)=>a.localeCompare(b,'en'));
    if (!ledger || !Array.isArray(ledger.rows) || JSON.stringify(ledger.rows.map(x=>x.filename).sort((a,b)=>a.localeCompare(b,'en'))) !== JSON.stringify(expectedMigrations)) throw new Error('Invalid recovery evidence');
    await target.query('BEGIN READ ONLY');
    try { await target.query(readOnlySchema()); await target.query('COMMIT'); }
    catch (error) { try { await target.query('ROLLBACK'); } catch {} throw error; }
    // Extension function audit and protected marker reconciliation remain mandatory.
    return { identityAndSchemaInvariantsVerified:true, tableAclVerified:true, safeToClear:false };
  } catch { throw new Error('Sandbox recovery verification failed; preserve pending state.'); }
}
module.exports = { verifySandboxRecovery };

"use strict";
const { createPrimaryQuery, createPrimaryClientFactory } = require("./sandboxKeyControlPlane");
const { createSandboxAccountAuthority } = require("./sandboxAccountAuthority");
const { loadSandboxAccountBaseline, verifySandboxAccountConnection } = require("./sandboxAccountBaseline");

// Unmounted. The caller must independently prove the effective primary/role
// identities, protect credentials and enforce service/socket limits. The fixed
// query never invokes public functions; executable invoker functions and their
// extension owners must be separately audited before any live use.
const GUARD = `SELECT current_schemas(false) = ARRAY['public']::name[]
 AND pg_my_temp_schema() = 0
 AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = ANY(ARRAY[
   'pg_read_all_data','pg_write_all_data','pg_read_server_files','pg_write_server_files',
   'pg_execute_server_program','pg_signal_backend','pg_monitor','pg_read_all_settings',
   'pg_read_all_stats','pg_stat_scan_tables','pg_checkpoint','pg_maintain','pg_create_subscription'
 ]) AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER'))
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'pg_catalog' AND p.proname = ANY(ARRAY['pg_read_file','pg_read_binary_file',
     'pg_ls_dir','pg_stat_file','lo_import','lo_export','pg_reload_conf','pg_rotate_logfile',
     'pg_create_restore_point','pg_switch_wal','pg_backup_start','pg_backup_stop','pg_promote'])
   AND pg_catalog.has_function_privilege(current_user, p.oid, 'EXECUTE'))
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname NOT IN ('public','pg_catalog','information_schema')
   AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%'
   AND (has_schema_privilege(current_user, n.oid, 'USAGE') OR has_schema_privilege(current_user, n.oid, 'CREATE')))
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prosecdef AND has_function_privilege(current_user, p.oid, 'EXECUTE'))
 AND NOT EXISTS (
  SELECT 1 FROM unnest(ARRAY['users','developer_project_test_accounts','developer_projects','developer_accounts']) AS t(name)
  WHERE has_table_privilege(current_user, name, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_any_column_privilege(current_user, name, 'INSERT,UPDATE,REFERENCES')
) AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
    AND c.relname NOT IN ('users','developer_project_test_accounts','developer_projects','developer_accounts')
    AND (has_table_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
) AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped
    AND c.relname IN ('users','developer_project_test_accounts','developer_projects','developer_accounts')
    AND has_column_privilege(current_user, c.oid, a.attnum, 'SELECT')
    AND NOT ((c.relname = 'users' AND a.attname = ANY(ARRAY['id','username','email','is_sandbox_test_account','sandbox_test_account_expires_at']))
      OR (c.relname = 'developer_project_test_accounts' AND a.attname = ANY(ARRAY['developer_project_id','user_id','status']))
      OR (c.relname = 'developer_projects' AND a.attname = ANY(ARRAY['id','developer_account_id','status']))
      OR (c.relname = 'developer_accounts' AND a.attname = ANY(ARRAY['id','status'])))
) AS safe`;
function createSandboxAccountControlPlane({ connectionString, Client, release, timeoutMs = 3000 } = {}) {
  if (typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release)) throw new TypeError("Account release identity required.");
  const createClient = createPrimaryClientFactory({ connectionString, Client, timeoutMs });
  const snapshots = new WeakMap();
  const verifyClient = async (client) => {
    const baseline = loadSandboxAccountBaseline(release), previous = snapshots.get(client);
    if (previous && JSON.stringify(previous) !== JSON.stringify(baseline)) throw new Error("Authority baseline changed.");
    if (await verifySandboxAccountConnection(client, baseline) !== true) throw new Error("Authority identity unavailable.");
    if (previous) snapshots.delete(client); else snapshots.set(client, baseline);
    return true;
  };
  const primaryQuery = createPrimaryQuery({ createClient, timeoutMs, verifyClient });
  const query = async (sql, params) => {
    const wrapped = `WITH guard AS (${GUARD}) SELECT guard.safe, result.* FROM guard LEFT JOIN LATERAL (${sql}) result ON guard.safe`;
    const response = await primaryQuery(wrapped, params);
    if (!response || !Array.isArray(response.rows) || response.rows.length < 1 || response.rows.some((row) => row.safe !== true)) throw new Error("Sandbox account authority unavailable.");
    return { rows: response.rows.filter((row) => row.project_id !== null).map((row) => ({ project_id: row.project_id, user_id: row.user_id, is_sandbox_test_account: row.is_sandbox_test_account, unexpired: row.unexpired, project_active: row.project_active, developer_active: row.developer_active })) };
  };
  return createSandboxAccountAuthority({ query });
}
module.exports = { createSandboxAccountControlPlane };

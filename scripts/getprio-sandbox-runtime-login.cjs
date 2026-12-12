'use strict';

// New-only separate-cluster LOGIN role. Caller owns the writer lock, trusted
// source, protected credentials and retained pending marker. Caller must close
// the admin connection on any failure, including failure to restore settings.
// No CLI or deployment integration is provided here.
const crypto = require('node:crypto');
const LOGIN = 'getprio_sandbox_login';
const RUNTIME = 'getprio_sandbox_runtime';
const identitySql = `SELECT (pg_control_system()).system_identifier::text AS cluster,
  d.oid::text AS db, current_database() AS name, pg_is_in_recovery() AS replica
  FROM pg_database d WHERE d.datname=current_database()`;
const one = value => {
  if (!value || !Array.isArray(value.rows) || value.rows.length !== 1) throw new Error('Invalid identity');
  return value.rows[0];
};
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function scramVerifier(password) {
  if (typeof password !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(password)) throw new Error('Invalid credential');
  const salt = crypto.randomBytes(16);
  const salted = crypto.pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const key = crypto.createHmac('sha256', salted).update('Client Key').digest();
  const stored = crypto.createHash('sha256').update(key).digest('base64');
  const server = crypto.createHmac('sha256', salted).update('Server Key').digest('base64');
  salted.fill(0); key.fill(0);
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${stored}:${server}`;
}

async function provisionRuntimeLogin({ admin, production, password, sandboxClusterFingerprint,
  productionDatabaseFingerprint, productionRoleFingerprint, runtimeId, persistMarker } = {}) {
  try {
    if (!admin || typeof admin.query !== 'function' || !production || typeof production.query !== 'function' || admin === production ||
        typeof persistMarker !== 'function' || !/^[1-9]\d*$/.test(runtimeId) ||
        ![sandboxClusterFingerprint, productionDatabaseFingerprint, productionRoleFingerprint].every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))) throw new Error('Invalid request');
    const verifier = scramVerifier(password);
    const prod = one(await production.query(identitySql));
    const sand = one(await admin.query(identitySql));
    if (!/^[1-9]\d*$/.test(prod.cluster) || !/^[1-9]\d*$/.test(prod.db) || !/^[1-9]\d*$/.test(sand.cluster) ||
        sand.name !== 'postgres' || prod.replica !== false || sand.replica !== false || prod.cluster === sand.cluster ||
        hash(sand.cluster) !== sandboxClusterFingerprint || hash(`${prod.cluster}:${prod.db}`) !== productionDatabaseFingerprint) throw new Error('Cluster identity mismatch');
    const prodRoles = await production.query('SELECT oid::text AS oid, rolname FROM pg_roles');
    if (!Array.isArray(prodRoles?.rows) || prodRoles.rows.some(x => x.rolname === LOGIN) ||
        prodRoles.rows.filter(x => hash(`${prod.cluster}:${x.oid}`) === productionRoleFingerprint).length !== 1) throw new Error('Production role mismatch');
    const roles = one(await admin.query(`SELECT
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$1) AS login_exists,
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$2 AND oid=$3::oid
        AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) AS runtime_safe`, [LOGIN, RUNTIME, runtimeId]));
    if (roles.login_exists !== false || roles.runtime_safe !== true || await persistMarker() !== true) throw new Error('Unsafe role state');
    const check = async () => {
      const current = one(await admin.query(identitySql));
      if (current.cluster !== sand.cluster || current.db !== sand.db || current.name !== 'postgres' || current.replica !== false) throw new Error('Sandbox identity changed');
    };
    await check();
    const preload = one(await admin.query(`SELECT current_setting('shared_preload_libraries') AS shared,
      current_setting('session_preload_libraries') AS session, current_setting('local_preload_libraries') AS local`));
    if ([preload.shared,preload.session,preload.local].some(x => typeof x !== 'string' || x.trim() !== '')) throw new Error('Unexpected audit extension');
    const triggers = one(await admin.query("SELECT EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtenabled <> 'D') AS active"));
    if (triggers.active !== false) throw new Error('Unexpected event trigger');
    const names = ['log_statement','log_min_duration_statement','log_parameter_max_length',
      'log_parameter_max_length_on_error','log_min_error_statement','log_error_verbosity'];
    const before = one(await admin.query(`SELECT current_setting('log_statement') AS log_statement,
      current_setting('log_min_duration_statement') AS log_min_duration_statement, current_setting('log_parameter_max_length') AS log_parameter_max_length,
      current_setting('log_parameter_max_length_on_error') AS log_parameter_max_length_on_error,
      current_setting('log_min_error_statement') AS log_min_error_statement, current_setting('log_error_verbosity') AS log_error_verbosity`));
    if (names.some(name => typeof before[name] !== 'string')) throw new Error('Invalid sandbox logging');
    try {
      await admin.query(`SET log_statement='none'; SET log_min_duration_statement=-1;
        SET log_parameter_max_length=0; SET log_parameter_max_length_on_error=0;
        SET log_min_error_statement='panic'; SET log_error_verbosity='terse'`);
      const logging = one(await admin.query(`SELECT current_setting('log_statement') AS statement,
        current_setting('log_min_duration_statement') AS duration, current_setting('log_parameter_max_length') AS parameters,
        current_setting('log_parameter_max_length_on_error') AS error_parameters,
        current_setting('log_min_error_statement') AS error_statement, current_setting('log_error_verbosity') AS verbosity`));
      if (logging.statement !== 'none' || logging.duration !== '-1' || logging.parameters !== '0' || logging.error_parameters !== '0' ||
          logging.error_statement !== 'panic' || logging.verbosity !== 'terse') throw new Error('Unsafe sandbox logging');
      await check();
      try {
        await admin.query("SELECT set_config('getprio.sandbox_verifier',$1,false)", [verifier]);
        await admin.query(`DO $bootstrap$ BEGIN EXECUTE format('CREATE ROLE ${LOGIN} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', current_setting('getprio.sandbox_verifier')); END $bootstrap$`);
      } finally { await admin.query('RESET getprio.sandbox_verifier'); }
    } finally {
      await admin.query('SELECT set_config(name,value,false) FROM unnest($1::text[],$2::text[]) AS settings(name,value)',
        [names,names.map(name => before[name])]);
    }
    await check();
    await admin.query(`GRANT ${RUNTIME} TO ${LOGIN}`);
    await check();
    const result = one(await admin.query(`SELECT r.oid::text AS oid, r.rolcanlogin, r.rolinherit,
      r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
      pg_has_role(r.oid,$1::oid,'MEMBER') AS runtime_member FROM pg_roles r WHERE r.rolname=$2`, [runtimeId, LOGIN]));
    if (!/^[1-9]\d*$/.test(result.oid) || result.rolcanlogin !== true || result.rolinherit !== true || result.runtime_member !== true ||
        ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls'].some(k => result[k] !== false)) throw new Error('Unsafe login role');
    return { loginRoleId: result.oid, pendingReview: true };
  } catch { throw new Error('Sandbox login provisioning failed; retain state for review.'); }
}
module.exports = { provisionRuntimeLogin };

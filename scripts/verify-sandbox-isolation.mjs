#!/usr/bin/env node
// Partial, read-only deployment gate. Does not establish full sandbox isolation.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const IDENTITY = `SELECT (pg_control_system()).system_identifier::text AS cluster_id,
  d.oid::text AS database_id, current_database() AS database_name,
  current_user AS role_name, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
  r.rolreplication, r.rolbypassrls
  FROM pg_database d JOIN pg_roles r ON r.rolname = current_user
  WHERE d.datname = current_database()`;
const INHERITED = `SELECT EXISTS (SELECT 1 FROM pg_roles r
  WHERE (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    AND pg_has_role(current_user, r.oid, 'MEMBER')) AS elevated`;
const ACCESS = `SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
  r.rolbypassrls, has_database_privilege(r.oid, current_database(), 'CONNECT') AS can_connect,
  pg_has_role(r.oid, current_user, 'MEMBER') AS member_of_runtime
  FROM pg_roles r WHERE r.rolname = $1`;

function single(result) {
  if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) throw new Error('Database identity could not be established.');
  return result.rows[0];
}
function identity(row) {
  for (const key of ['cluster_id', 'database_id', 'database_name', 'role_name']) {
    if (typeof row[key] !== 'string' || !row[key]) throw new Error('Database identity is incomplete.');
  }
  for (const key of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls']) {
    if (typeof row[key] !== 'boolean') throw new Error('Role privileges are incomplete.');
  }
  return row;
}
function privileged(role) {
  return ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls'].some(key => role[key]);
}
export async function verifyIsolation(production, sandbox) {
  const prod = identity(single(await production.query(IDENTITY)));
  const sand = identity(single(await sandbox.query(IDENTITY)));
  if (prod.cluster_id === sand.cluster_id && prod.database_id === sand.database_id) throw new Error('Production and sandbox resolve to the same database.');
  if (privileged(sand)) throw new Error('Sandbox role has elevated database privileges.');
  const inherited = single(await sandbox.query(INHERITED));
  if (typeof inherited.elevated !== 'boolean' || inherited.elevated) throw new Error('Sandbox inherited privileges are unsafe or unknown.');
  const access = await production.query(ACCESS, [sand.role_name]);
  if (!access || !Array.isArray(access.rows) || access.rows.length > 1) throw new Error('Production role access could not be established.');
  if (access.rows.length === 0 && prod.cluster_id === sand.cluster_id) throw new Error('Sandbox role is missing from production cluster.');
  if (access.rows.length === 1) {
    const role = access.rows[0];
    for (const key of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls', 'can_connect', 'member_of_runtime']) {
      if (typeof role[key] !== 'boolean') throw new Error('Production role access is incomplete.');
    }
    if (privileged(role) || role.can_connect || role.member_of_runtime) throw new Error('Sandbox-named role can access or administer production.');
  }
  return { sameCluster: prod.cluster_id === sand.cluster_id };
}

async function main() {
  const productionUrl = process.env.ISOLATION_PRODUCTION_DATABASE_URL;
  const sandboxUrl = process.env.ISOLATION_SANDBOX_DATABASE_URL;
  if (!productionUrl || !sandboxUrl) throw new Error('Both database connections are required.');
  const require = createRequire(new URL('../backend/package.json', import.meta.url));
  const { Client } = require('pg');
  const production = new Client({ connectionString: productionUrl, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  const sandbox = new Client({ connectionString: sandboxUrl, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  try {
    await production.connect();
    await sandbox.connect();
    const result = await verifyIsolation(production, sandbox);
    console.log(`PASS: database identity and limited role checks (${result.sameCluster ? 'same cluster, distinct databases' : 'distinct clusters'}). This does not establish full isolation.`);
  } finally {
    await Promise.allSettled([production.end(), sandbox.end()]);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    // Driver errors may contain credentials or query details; never print them.
    console.error('FAIL: database identity or privilege verification failed.');
    process.exitCode = 1;
  });
}

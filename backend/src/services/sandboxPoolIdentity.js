"use strict";

// Checks one already-connected client only. The caller must establish baseline
// authenticity, production role isolation, and recheck each connection/drift.
const IDENTITY_SQL = `SELECT (pg_control_system()).system_identifier::text AS cluster_id,
  d.oid::text AS database_id, r.oid::text AS role_id,
  r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
  pg_is_in_recovery() AS replica,
  has_database_privilege(current_user, current_database(), 'CREATE') AS can_create,
  EXISTS (SELECT 1 FROM pg_roles privileged
    WHERE (privileged.rolsuper OR privileged.rolcreatedb OR privileged.rolcreaterole OR privileged.rolreplication OR privileged.rolbypassrls)
      AND pg_has_role(current_user, privileged.oid, 'MEMBER')) AS inherited_elevated
  FROM pg_database d JOIN pg_roles r ON r.rolname = current_user
  WHERE d.datname = current_database()`;
const ids = ["clusterId", "databaseId", "roleId"];
const decimal = (value) => typeof value === "string" && /^[1-9][0-9]*$/.test(value);
async function verifySandboxConnection(client, baseline) {
  try {
    if (!client || typeof client.query !== "function" || !baseline ||
        !ids.every((name) => decimal(baseline[name])) ||
        !decimal(baseline.productionClusterId) || !decimal(baseline.productionDatabaseId)) throw new Error();
    const result = await client.query(IDENTITY_SQL);
    if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) throw new Error();
    const row = result.rows[0];
    if (row.cluster_id !== baseline.clusterId || row.database_id !== baseline.databaseId || row.role_id !== baseline.roleId ||
        (row.cluster_id === baseline.productionClusterId && row.database_id === baseline.productionDatabaseId)) throw new Error();
    for (const name of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls", "replica", "can_create", "inherited_elevated"]) {
      if (row[name] !== false) throw new Error();
    }
    return true;
  } catch {
    throw new Error("Sandbox database verification failed.");
  }
}
module.exports = { verifySandboxConnection };

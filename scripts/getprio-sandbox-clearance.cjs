'use strict';
const { verifySandboxRecovery } = require('./getprio-sandbox-recovery.cjs');
const EXTENSIONS = `SELECT e.extname AS name, n.nspname AS schema FROM pg_catalog.pg_extension e
 JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace ORDER BY e.extname`;
const ROUTINES = `SELECT e.extname AS extension, n.nspname AS schema, p.proname AS name,
 p.prosecdef AS definer, l.lanname AS language, p.probin AS library, p.proowner::text AS owner
 FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_depend d ON d.refclassid='pg_catalog.pg_extension'::regclass
 AND d.refobjid=e.oid AND d.classid='pg_catalog.pg_proc'::regclass AND d.deptype='e'
 JOIN pg_catalog.pg_proc p ON p.oid=d.objid JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 JOIN pg_catalog.pg_language l ON l.oid=p.prolang
 WHERE pg_catalog.has_function_privilege($1::oid,p.oid,'EXECUTE') ORDER BY e.extname,n.nspname,p.proname,p.oid`;
const IDENTITY = `SELECT r.oid::text AS admin FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`;
const LOGIN = `SELECT r.rolcanlogin AS login, r.rolinherit AS inherit,
 (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS elevated,
 COALESCE((SELECT array_agg(m.roleid::text ORDER BY m.roleid::text) FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid),ARRAY[]::text[]) AS memberships
 FROM pg_catalog.pg_roles r WHERE r.oid=$1::oid`;
const DIRECT = `SELECT EXISTS(
 SELECT 1 FROM pg_catalog.pg_class o CROSS JOIN LATERAL pg_catalog.aclexplode(o.relacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_namespace o CROSS JOIN LATERAL pg_catalog.aclexplode(o.nspacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_proc o CROSS JOIN LATERAL pg_catalog.aclexplode(o.proacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_database o CROSS JOIN LATERAL pg_catalog.aclexplode(o.datacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_type o CROSS JOIN LATERAL pg_catalog.aclexplode(o.typacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_language o CROSS JOIN LATERAL pg_catalog.aclexplode(o.lanacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_foreign_server o CROSS JOIN LATERAL pg_catalog.aclexplode(o.srvacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_foreign_data_wrapper o CROSS JOIN LATERAL pg_catalog.aclexplode(o.fdwacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_largeobject_metadata o CROSS JOIN LATERAL pg_catalog.aclexplode(o.lomacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_tablespace o CROSS JOIN LATERAL pg_catalog.aclexplode(o.spcacl) a WHERE a.grantee=$1::oid
 UNION ALL SELECT 1 FROM pg_catalog.pg_default_acl o CROSS JOIN LATERAL pg_catalog.aclexplode(o.defaclacl) a WHERE a.grantee=$1::oid
 ) AS granted`;
const NON_EXTENSION = `SELECT n.nspname AS schema,p.proname AS name,p.prosecdef AS definer,
 l.lanname AS language,p.prorettype='pg_catalog.trigger'::regtype AS is_trigger,p.proowner::text AS owner
 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 JOIN pg_catalog.pg_language l ON l.oid=p.prolang
 WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_temp_%'
 AND pg_catalog.has_function_privilege($1::oid,p.oid,'EXECUTE')
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid='pg_catalog.pg_proc'::regclass
 AND d.objid=p.oid AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e')
 ORDER BY n.nspname,p.proname,p.oid`;
const SURFACES = `SELECT
 EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname NOT LIKE 'pg_temp_%'
 AND pg_catalog.has_schema_privilege($1::oid,n.oid,'CREATE')) AS create_schema,
 EXISTS(SELECT 1 FROM pg_catalog.pg_foreign_server s WHERE pg_catalog.has_server_privilege($1::oid,s.oid,'USAGE')) AS foreign_server,
 EXISTS(SELECT 1 FROM pg_catalog.pg_largeobject_metadata o WHERE pg_catalog.has_largeobject_privilege($1::oid,o.oid,'SELECT')
 OR pg_catalog.has_largeobject_privilege($1::oid,o.oid,'UPDATE')) AS large_object`;
const decimal = value => typeof value==='string' && /^[1-9]\d*$/.test(value);

const extensionPaths = { btree_gist: ['public','$libdir/btree_gist'], plpgsql: ['pg_catalog','$libdir/plpgsql'] };
async function verifyRoleSurfaces(target, role, receipt, identity) {
      const result=await target.query(ROUTINES,[role]);
      if (!Array.isArray(result?.rows)) throw new Error('Invalid sandbox evidence');
      for (const row of result.rows) {
        const expected=extensionPaths[row.extension];
        if (!expected || row.schema!==expected[0] || row.library!==expected[1] || row.language!=='c' ||
            row.definer!==false || row.owner!==identity.rows[0].admin || !/^\w+$/.test(row.name)) throw new Error('Invalid sandbox evidence');
      }
      const repeated=await target.query(ROUTINES,[role]);
      if (JSON.stringify(repeated?.rows)!==JSON.stringify(result.rows)) throw new Error('Invalid sandbox evidence');
      const other=await target.query(NON_EXTENSION,[role]);
      if (!Array.isArray(other?.rows) || other.rows.some(row=>row.schema!=='public' || row.definer!==false ||
          row.language!=='plpgsql' || row.is_trigger!==true || row.owner!==receipt.ownerId)) throw new Error('Invalid sandbox evidence');
      const surfaces=await target.query(SURFACES,[role]);
      if (surfaces?.rows?.length!==1 || ['create_schema','foreign_server','large_object'].some(key=>surfaces.rows[0][key]!==false) ||
          Object.keys(surfaces.rows[0]).length!==3) throw new Error('Invalid sandbox evidence');
      if (JSON.stringify((await target.query(NON_EXTENSION,[role]))?.rows)!==JSON.stringify(other.rows) ||
          JSON.stringify((await target.query(SURFACES,[role]))?.rows)!==JSON.stringify(surfaces.rows)) throw new Error('Invalid sandbox evidence');
}

// Caller must hold the authenticated writer lock and bind this read-only audit
// to the same marker, receipt, trusted source and host-library provenance.
async function verifySandboxClearance({ admin, production, target, receipt, loginRoleId } = {}) {
  try {
    if (!receipt || !decimal(receipt.runtimeId) || !decimal(loginRoleId)) throw new Error('Invalid sandbox evidence');
    const recovered=await verifySandboxRecovery({ admin,production,target,receipt });
    if (recovered?.identityAndSchemaInvariantsVerified!==true || recovered.tableAclVerified!==true || recovered.safeToClear!==false) throw new Error('Invalid sandbox evidence');
    const identity=await admin.query(IDENTITY);
    if (identity?.rows?.length!==1 || !decimal(identity.rows[0].admin)) throw new Error('Invalid sandbox evidence');
    const login=await target.query(LOGIN,[loginRoleId]);
    const direct=await target.query(DIRECT,[loginRoleId]);
    if (login?.rows?.length!==1 || login.rows[0].login!==true || login.rows[0].inherit!==true || login.rows[0].elevated!==false ||
        JSON.stringify(login.rows[0].memberships)!==JSON.stringify([receipt.runtimeId]) || direct?.rows?.length!==1 || direct.rows[0].granted!==false) throw new Error('Invalid sandbox evidence');
    const extensions=await target.query(EXTENSIONS);
    if (JSON.stringify(extensions?.rows)!==JSON.stringify([{name:'btree_gist',schema:'public'},{name:'plpgsql',schema:'pg_catalog'}])) throw new Error('Invalid sandbox evidence');
    for (const role of [receipt.runtimeId,loginRoleId]) await verifyRoleSurfaces(target, role, receipt, identity);
    if (JSON.stringify((await target.query(EXTENSIONS))?.rows)!==JSON.stringify(extensions.rows)) throw new Error('Invalid sandbox evidence');
    if (JSON.stringify((await target.query(LOGIN,[loginRoleId]))?.rows)!==JSON.stringify(login.rows) ||
        JSON.stringify((await target.query(DIRECT,[loginRoleId]))?.rows)!==JSON.stringify(direct.rows)) throw new Error('Invalid sandbox evidence');
    // This partial read-only audit does not authorize marker removal.
    return { recoveryVerified:true, extensionSurfaceVerified:true, safeToClear:false };
  } catch { throw new Error('Sandbox clearance unavailable; preserve pending state.'); }
}
module.exports={verifySandboxClearance};

'use strict';
// Data-producing primitive only. The caller must authenticate source and all
// cluster fingerprints, isolate this disposable cluster from host data/network,
// hold its own lock, and retain the new-only marker and cluster on failure.
const { createHash } = require('node:crypto');
const { provisionSandbox } = require('./getprio-sandbox-provisioner.cjs');
const { measureSandboxSchema } = require('./getprio-sandbox-schema-evidence.cjs');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const numeric = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const one = result => {
  if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) throw new Error('Invalid sandbox evidence');
  return result.rows[0];
};
const identitySql = `SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_id,
 d.oid::text AS database_id,current_database() AS database_name,pg_catalog.pg_is_in_recovery() AS replica
 FROM pg_catalog.pg_database d WHERE d.datname=current_database()`;

// This synthetic client supplies only a sentinel to the existing separate-
// cluster provisioning guard; it never connects to a production database.
function sentinelProduction() {
  return { query: async sql => {
    if (sql.includes('pg_control_system()')) return { rows:[{cluster_id:'1',database_id:'1',database_name:'synthetic_sentinel',replica:false}] };
    if (sql.includes('SELECT oid::text AS id FROM pg_roles')) return {rows:[{id:'1'}]};
    if (sql.includes('SELECT EXISTS') && sql.includes('pg_roles')) return {rows:[{roles:false}]};
    throw new Error('Unexpected sentinel query');
  } };
}

function validateReferenceInput({admin,connectTarget,persistMarker,verifyBoundary,release,sourceDigest,referenceClusterFingerprint,sandboxClusterFingerprint,productionClusterFingerprint,libraryHashes,provision,measure}) {
  if (!admin || typeof admin.query!=='function' || typeof connectTarget!=='function' || typeof persistMarker!=='function' || typeof verifyBoundary!=='function' ||
        typeof provision!=='function' || typeof measure!=='function' || typeof release!=='string' || !/^[a-f0-9]{40}$/.test(release) ||
        ![sourceDigest,referenceClusterFingerprint,sandboxClusterFingerprint,productionClusterFingerprint].every(hex) ||
        new Set([referenceClusterFingerprint,sandboxClusterFingerprint,productionClusterFingerprint]).size!==3 ||
        !libraryHashes || Object.keys(libraryHashes).length!==2 || !Object.hasOwn(libraryHashes,'btree_gist') || !Object.hasOwn(libraryHashes,'plpgsql') || !Object.values(libraryHashes).every(hex)) throw new Error('Invalid sandbox evidence');
}

async function buildSandboxReference({admin,connectTarget,persistMarker,verifyBoundary,release,sourceDigest,
  referenceClusterFingerprint,sandboxClusterFingerprint,productionClusterFingerprint,libraryHashes,
  provision=provisionSandbox,measure=measureSandboxSchema}={}) {
  let target; let completed=false; let result;
  try {
    validateReferenceInput({admin,connectTarget,persistMarker,verifyBoundary,release,sourceDigest,referenceClusterFingerprint,sandboxClusterFingerprint,productionClusterFingerprint,libraryHashes,provision,measure});
    const checkBoundary=async()=>{if (await verifyBoundary()!==true) throw new Error('Invalid sandbox evidence');};
    const guarded=client=>{
      if (!client || typeof client.query!=='function' || typeof client.end!=='function') throw new Error('Invalid sandbox evidence');
      return {query:async(...args)=>{await checkBoundary();return client.query(...args);},end:()=>client.end()};
    };
    const guardedAdmin={query:async(...args)=>{await checkBoundary();return admin.query(...args);}};
    const guardedTarget=async name=>{await checkBoundary();return guarded(await connectTarget(name));};
    await checkBoundary();
    const initial=one(await guardedAdmin.query(identitySql));
    if (!numeric(initial.cluster_id) || !numeric(initial.database_id) || initial.database_name!=='postgres' || initial.replica!==false ||
        hash(initial.cluster_id)!==referenceClusterFingerprint) throw new Error('Invalid sandbox evidence');
    const checkAdmin=async()=>{
      await checkBoundary();
      const current=one(await guardedAdmin.query(identitySql));
      if (current.cluster_id!==initial.cluster_id || current.database_id!==initial.database_id || current.database_name!=='postgres' || current.replica!==false) throw new Error('Invalid sandbox evidence');
    };
    const production=sentinelProduction();
    let marked=false;
    const mark=async()=>{
      if (marked || await verifyBoundary()!==true || await persistMarker()!==true) throw new Error('Invalid sandbox evidence');
      marked=true;
      return true;
    };
    await provision({admin:guardedAdmin,production,connectTarget:guardedTarget,persistMarker:mark,clusterMode:'separate',
      sandboxClusterFingerprint:referenceClusterFingerprint,productionDatabaseFingerprint:hash('1:1'),productionRoleFingerprint:hash('1:1')});
    if (!marked) throw new Error('Invalid sandbox evidence');
    await checkAdmin();
    const roles=await guardedAdmin.query(`SELECT rolname,oid::text AS id,rolcanlogin,rolinherit,rolsuper,rolcreatedb,rolcreaterole,
      rolreplication,rolbypassrls,EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=pg_roles.oid) AS memberships
      FROM pg_catalog.pg_roles WHERE rolname IN ('getprio_sandbox_runtime','getprio_sandbox_login') ORDER BY rolname`);
    if (!Array.isArray(roles?.rows) || roles.rows.length!==1 || roles.rows[0].rolname!=='getprio_sandbox_runtime' || !numeric(roles.rows[0].id) ||
        ['rolcanlogin','rolinherit','rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','memberships'].some(key=>roles.rows[0][key]!==false)) throw new Error('Invalid sandbox evidence');
    const runtimeId=roles.rows[0].id;
    await checkAdmin(); await guardedAdmin.query('CREATE ROLE getprio_sandbox_login LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS');
    await checkAdmin(); await guardedAdmin.query('GRANT getprio_sandbox_runtime TO getprio_sandbox_login');
    await checkAdmin();
    const login=one(await guardedAdmin.query(`SELECT r.oid::text AS id,r.rolcanlogin,r.rolinherit,r.rolsuper,r.rolcreatedb,r.rolcreaterole,
      r.rolreplication,r.rolbypassrls,pg_catalog.pg_has_role(r.oid,$1::oid,'MEMBER') AS runtime_member,
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid AND m.roleid<>$1::oid) AS extra_membership
      FROM pg_catalog.pg_roles r WHERE r.rolname='getprio_sandbox_login'`,[runtimeId]));
    if (!numeric(login.id) || login.id===runtimeId || login.rolcanlogin!==true || login.rolinherit!==true || login.runtime_member!==true || login.extra_membership!==false ||
        ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls'].some(key=>login[key]!==false)) throw new Error('Invalid sandbox evidence');
    target=await guardedTarget('getprio_sandbox');
    const targetIdentity=one(await target.query(identitySql));
    if (targetIdentity.cluster_id!==initial.cluster_id || targetIdentity.database_name!=='getprio_sandbox' || targetIdentity.replica!==false ||
        !numeric(targetIdentity.database_id) || targetIdentity.database_id===initial.database_id) throw new Error('Invalid sandbox evidence');
    await target.query('SET search_path = pg_catalog, public');
    const version=one(await target.query("SELECT current_setting('server_version_num') AS version"));
    if (!numeric(version.version)) throw new Error('Invalid sandbox evidence');
    const extensionResult=await target.query(`SELECT e.extname AS name,e.extversion AS version,n.nspname AS schema
      FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace ORDER BY e.extname`);
    const extensions=extensionResult?.rows;
    if (!Array.isArray(extensions) || extensions.length!==2 || extensions[0].name!=='btree_gist' || extensions[0].schema!=='public' ||
        extensions[1].name!=='plpgsql' || extensions[1].schema!=='pg_catalog' || extensions.some(x=>typeof x.version!=='string' || !x.version)) throw new Error('Invalid sandbox evidence');
    await checkAdmin();const schemaHash=await measure({client:target,runtimeId,loginRoleId:login.id});
    if (!hex(schemaHash)) throw new Error('Invalid sandbox evidence');
    const again=one(await target.query(identitySql));
    if (again.cluster_id!==targetIdentity.cluster_id || again.database_id!==targetIdentity.database_id || again.database_name!==targetIdentity.database_name || again.replica!==false) throw new Error('Invalid sandbox evidence');
    await checkAdmin();
    completed=true;
    result={version:1,release,sourceDigest,serverVersion:version.version,extensions,libraryHashes:{...libraryHashes},schemaHash,pendingReview:true,safeToClear:false};
  } catch { throw new Error('Sandbox reference unavailable; retain reference state.'); }
  finally { if (target && typeof target.end==='function') { try { await target.end(); } catch { if (completed) result=undefined; } } }
  if (!result) throw new Error('Sandbox reference unavailable; retain reference state.');
  return result;
}
module.exports={buildSandboxReference};

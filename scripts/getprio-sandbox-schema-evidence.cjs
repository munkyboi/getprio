'use strict';
const { createHash } = require('node:crypto');
const decimal=value=>typeof value==='string' && /^[1-9]\d*$/.test(value);
const reachable=`(pg_catalog.has_table_privilege($1::oid,c.oid,'SELECT,INSERT,UPDATE,DELETE') OR
 pg_catalog.has_any_column_privilege($1::oid,c.oid,'SELECT,INSERT,UPDATE') OR
 pg_catalog.has_table_privilege($2::oid,c.oid,'SELECT,INSERT,UPDATE,DELETE') OR
 pg_catalog.has_any_column_privilege($2::oid,c.oid,'SELECT,INSERT,UPDATE'))`;
const queries=[
 `SELECT p.oid::regprocedure::text AS identity,left(pg_catalog.pg_get_functiondef(p.oid),65537) AS definition,
 p.prosecdef AS definer,pg_catalog.pg_get_userbyid(p.proowner) AS owner
 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_temp_%' AND p.prokind='f' AND
 (pg_catalog.has_function_privilege($1::oid,p.oid,'EXECUTE') OR pg_catalog.has_function_privilege($2::oid,p.oid,'EXECUTE'))
 ORDER BY p.oid::regprocedure::text`,
 `SELECT n.nspname AS schema,c.relname AS relation,t.tgname AS name,left(pg_catalog.pg_get_triggerdef(t.oid,true),65537) AS definition,
 t.tgenabled AS enabled,left(pg_catalog.pg_get_functiondef(p.oid),65537) AS function_definition,
 p.prosecdef AS definer,pg_catalog.pg_get_userbyid(p.proowner) AS function_owner
 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema')
 AND n.nspname NOT LIKE 'pg_temp_%' AND NOT t.tgisinternal AND ${reachable}
 ORDER BY n.nspname,c.relname,t.tgname`,
 `SELECT n.nspname AS schema,c.relname AS relation,c.relkind AS kind,left(pg_catalog.pg_get_viewdef(c.oid,true),65537) AS definition,
 c.reloptions AS options,pg_catalog.pg_get_userbyid(c.relowner) AS owner FROM pg_catalog.pg_class c
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema')
 AND n.nspname NOT LIKE 'pg_temp_%' AND c.relkind IN ('v','m') AND ${reachable}
 ORDER BY n.nspname,c.relname`,
 `SELECT n.nspname AS schema,c.relname AS relation,c.relrowsecurity AS enabled,c.relforcerowsecurity AS forced,
 p.polname AS name,p.polcmd AS command,p.polpermissive AS permissive,
 left(pg_catalog.pg_get_expr(p.polqual,p.polrelid),65537) AS using_expression,
 left(pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid),65537) AS check_expression,
 ARRAY(SELECT CASE WHEN x=0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(x) END FROM unnest(p.polroles) x ORDER BY 1) AS roles
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 LEFT JOIN pg_catalog.pg_policy p ON p.polrelid=c.oid WHERE n.nspname NOT IN ('pg_catalog','information_schema')
 AND n.nspname NOT LIKE 'pg_temp_%' AND c.relkind IN ('r','p') AND ${reachable}
 ORDER BY n.nspname,c.relname,p.polname`,
 `SELECT COALESCE(r.rolname,'ALL') AS role,CASE WHEN s.setdatabase=0 THEN 'all' ELSE 'current' END AS scope,
 s.setconfig AS settings FROM pg_catalog.pg_db_role_setting s LEFT JOIN pg_catalog.pg_roles r ON r.oid=s.setrole
 WHERE (s.setrole=0 OR s.setrole IN ($1::oid,$2::oid) OR
 (r.oid IS NOT NULL AND (pg_catalog.pg_has_role($1::oid,r.oid,'MEMBER') OR pg_catalog.pg_has_role($2::oid,r.oid,'MEMBER'))))
 AND s.setdatabase IN (0,(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())) ORDER BY role,scope`,
 `SELECT n.nspname AS schema,t.typname AS name,t.typtype AS kind,t.typcategory AS category,
 pg_catalog.pg_get_userbyid(t.typowner) AS owner,t.typacl::text AS acl,
 pg_catalog.format_type(t.typbasetype,t.typtypmod) AS base_type,t.typnotnull AS not_null,t.typisdefined AS defined,
 t.typinput::regprocedure::text AS input_function,t.typoutput::regprocedure::text AS output_function,
 CASE WHEN i.oid IS NULL THEN NULL ELSE left(pg_catalog.pg_get_functiondef(i.oid),65537) END AS input_implementation,
 pg_catalog.pg_get_userbyid(i.proowner) AS input_owner,i.prosecdef AS input_definer,i.proconfig AS input_settings,i.probin AS input_library,
 CASE WHEN o.oid IS NULL THEN NULL ELSE left(pg_catalog.pg_get_functiondef(o.oid),65537) END AS output_implementation,
 pg_catalog.pg_get_userbyid(o.proowner) AS output_owner,o.prosecdef AS output_definer,o.proconfig AS output_settings,o.probin AS output_library,
 ARRAY(SELECT pg_catalog.pg_get_constraintdef(c.oid,true) FROM pg_catalog.pg_constraint c WHERE c.contypid=t.oid ORDER BY c.conname) AS constraints
 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
 LEFT JOIN pg_catalog.pg_proc i ON i.oid=t.typinput LEFT JOIN pg_catalog.pg_proc o ON o.oid=t.typoutput
 WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_temp_%'
 AND (pg_catalog.has_schema_privilege($1::oid,n.oid,'USAGE') OR pg_catalog.has_schema_privilege($2::oid,n.oid,'USAGE'))
 ORDER BY n.nspname,t.typname`,
 `SELECT n.nspname AS schema,o.oprname AS name,pg_catalog.format_type(o.oprleft,NULL) AS left_type,
 pg_catalog.format_type(o.oprright,NULL) AS right_type,pg_catalog.format_type(o.oprresult,NULL) AS result_type,
 pg_catalog.pg_get_userbyid(o.oprowner) AS owner,left(pg_catalog.pg_get_functiondef(p.oid),65537) AS implementation,
 pg_catalog.pg_get_userbyid(p.proowner) AS function_owner,p.prosecdef AS definer,p.proconfig AS function_settings,p.probin AS library
 FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid=o.oprnamespace
 JOIN pg_catalog.pg_proc p ON p.oid=o.oprcode
 WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_temp_%'
 AND (pg_catalog.has_schema_privilege($1::oid,n.oid,'USAGE') OR pg_catalog.has_schema_privilege($2::oid,n.oid,'USAGE'))
 ORDER BY n.nspname,o.oprname,left_type,right_type`,
 `SELECT pg_catalog.format_type(c.castsource,NULL) AS source_type,pg_catalog.format_type(c.casttarget,NULL) AS target_type,
 c.castcontext AS context,c.castmethod AS method,
 CASE WHEN p.oid IS NULL THEN NULL ELSE left(pg_catalog.pg_get_functiondef(p.oid),65537) END AS implementation,
 pg_catalog.pg_get_userbyid(p.proowner) AS function_owner,p.prosecdef AS definer,p.proconfig AS function_settings,p.probin AS library
 FROM pg_catalog.pg_cast c JOIN pg_catalog.pg_type s ON s.oid=c.castsource
 JOIN pg_catalog.pg_type t ON t.oid=c.casttarget JOIN pg_catalog.pg_namespace sn ON sn.oid=s.typnamespace
 JOIN pg_catalog.pg_namespace tn ON tn.oid=t.typnamespace LEFT JOIN pg_catalog.pg_proc p ON p.oid=c.castfunc
 LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid=p.pronamespace
 WHERE (sn.nspname NOT IN ('pg_catalog','information_schema') OR tn.nspname NOT IN ('pg_catalog','information_schema')
 OR (pn.nspname IS NOT NULL AND pn.nspname NOT IN ('pg_catalog','information_schema')))
 AND sn.nspname NOT LIKE 'pg_temp_%' AND tn.nspname NOT LIKE 'pg_temp_%'
 AND (pg_catalog.has_schema_privilege($1::oid,sn.oid,'USAGE') OR pg_catalog.has_schema_privilege($2::oid,sn.oid,'USAGE'))
 AND (pg_catalog.has_schema_privilege($1::oid,tn.oid,'USAGE') OR pg_catalog.has_schema_privilege($2::oid,tn.oid,'USAGE'))
 ORDER BY source_type,target_type`];

async function collect(client, runtimeId, loginRoleId) {
      const all=[];let size=0;
      for (const sql of queries) {
        const rows=[];
        for (let offset=0;offset<=20000;offset+=100) {
          const result=await client.query(sql+' LIMIT 100 OFFSET $3',[runtimeId,loginRoleId,offset]);
          if (!Array.isArray(result?.rows) || result.rows.length>100 || (offset===20000 && result.rows.length)) throw new Error('Invalid sandbox evidence');
          for (const row of result.rows) {
            const bytes=Buffer.byteLength(JSON.stringify(row));if (bytes>65536 || (size+=bytes)>4*1024*1024) throw new Error('Invalid sandbox evidence');
            rows.push(row);
          }
          if (result.rows.length<100) break;
        }
        all.push(rows);
      }
      const encoded=JSON.stringify(all);
      if (Buffer.byteLength(encoded)>4*1024*1024) throw new Error('Invalid sandbox evidence');
      return createHash('sha256').update(encoded).digest('hex');
}

// Data only. Caller must authenticate expected evidence, hold the writer lock,
// and control privileged DDL throughout the read-only transaction.
async function measureSandboxSchema({client,runtimeId,loginRoleId}={}) {
  try {
    if (!client || typeof client.query!=='function' || !decimal(runtimeId) || !decimal(loginRoleId)) throw new Error('Invalid sandbox evidence');
    const contextSql="SELECT current_setting('search_path') AS search_path, current_setting('server_version_num') AS version";
    const context=await client.query(contextSql);
    if (context?.rows?.length!==1 || context.rows[0].search_path!=='pg_catalog, public' || !/^[1-9]\d*$/.test(context.rows[0].version)) throw new Error('Invalid sandbox evidence');
    const first=await collect(client,runtimeId,loginRoleId);
    if (await collect(client,runtimeId,loginRoleId)!==first || JSON.stringify((await client.query(contextSql))?.rows)!==JSON.stringify(context.rows)) throw new Error('Invalid sandbox evidence');
    return createHash('sha256').update(JSON.stringify({context:context.rows[0],schema:first})).digest('hex');
  } catch { throw new Error('Sandbox schema evidence unavailable.'); }
}
module.exports={measureSandboxSchema};

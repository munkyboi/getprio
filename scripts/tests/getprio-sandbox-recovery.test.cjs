'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { orderedMigrationFiles } = require('../helpers/migration-order.cjs');
const { verifySandboxRecovery } = require('../getprio-sandbox-recovery.cjs');
const hash = n => createHash('sha256').update(`1:${n}`).digest('hex');
const receipt = {clusterId:'1',sandboxId:'3',ownerId:'5',runtimeId:'6',productionId:'2',productionRoleId:'4',productionDatabaseFingerprint:hash(2),productionRoleFingerprint:hash(4)};
function fixture() {
 const ledger=orderedMigrationFiles(path.resolve(__dirname,'../../database/migrations')).map(x=>({filename:path.basename(x)})).sort((a,b)=>a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
 const admin={query:async q=>q.includes('pg_auth_members')?{rows:[]}:{rows:[q.includes('owner_prod_connect')?{owner:'5',runtime:'6',owner_prod_connect:false,runtime_prod_connect:false,owner_prod_member:false,runtime_prod_member:false}:{cluster:'1',db:'7',name:'postgres',replica:false}]}};
 const production={query:async()=>({rows:[{cluster:'1',db:'2',name:'prod',replica:false}]})};
 const grants={developer_api_profiles:['INSERT','SELECT','UPDATE'],developer_api_queues:['INSERT','SELECT','UPDATE'],developer_api_tickets:['INSERT','SELECT','UPDATE'],developer_api_operations:['INSERT','SELECT','UPDATE'],developer_sandbox_daily_allowances:['INSERT','SELECT','UPDATE'],security_rate_limit_buckets:['INSERT','SELECT','UPDATE'],developer_api_ticket_events:['INSERT','SELECT'],developer_project_rate_limits:['SELECT'],sandbox_project_identity:['INSERT','SELECT'],sandbox_actor_identity:['INSERT','SELECT'],sandbox_authorization_projection:['INSERT','SELECT']};
 const table=Object.entries(grants).flatMap(([name,values])=>values.map(privilege=>({name,privilege})));
 const columns=['users:id:SELECT','users:email:SELECT','users:is_sandbox_test_account:SELECT','users:sandbox_test_account_expires_at:SELECT','developer_project_test_accounts:user_id:SELECT','developer_project_test_accounts:developer_project_id:SELECT','developer_project_test_accounts:status:SELECT','sandbox_authorization_projection:last_seen_at:UPDATE'].map(x=>{const [name,column_name,privilege]=x.split(':');return {name,column_name,privilege};});
 const target={query:async q=>q.includes('AS schema_usage')?{rows:[{connect:true,db_create:false,db_temp:false,schema_usage:true,schema_create:false,other_schema:false}]}:q.includes('has_sequence_privilege')?{rows:[{name:'developer_api_ticket_events_id_seq',privilege:'USAGE'}]}:q.includes('has_function_privilege')?{rows:[{control:true,dangerous:false}]}:q.includes('has_column_privilege')?{rows:columns}:q.includes('has_table_privilege')?{rows:table}:q.includes('pg_control_system')?{rows:[{cluster:'1',db:'3',owner:'5',name:'getprio_sandbox',replica:false}]}:q.includes('schema_migrations ORDER BY')?{rows:ledger}:{rows:[]}};
 return {admin,production,target,receipt};
}
test('verified identity and schema checks never authorize clearing without ACL review',async()=>{
 assert.deepEqual(await verifySandboxRecovery(fixture()),{identityAndSchemaInvariantsVerified:true,tableAclVerified:true,safeToClear:false});
});
test('wrong production identity or missing ledger fails closed',async()=>{
 const x=fixture(); await assert.rejects(verifySandboxRecovery({...x,receipt:{...receipt,productionId:'8'}}),/preserve pending state/);
 x.target.query=async q=>q.includes('pg_control_system')?{rows:[{cluster:'1',db:'3',owner:'5',name:'getprio_sandbox',replica:false}]}:{rows:[]};
 await assert.rejects(verifySandboxRecovery(x),/preserve pending state/);
});

test('changed database owner fails closed',async()=>{
 const x=fixture();const orig=x.target.query;x.target.query=async q=>q.includes('pg_control_system')?{rows:[{cluster:'1',db:'3',owner:'99',name:'getprio_sandbox',replica:false}]}:orig(q);
 await assert.rejects(verifySandboxRecovery(x),/preserve pending state/);
});
test('unexpected sequence or dangerous function privilege fails closed',async()=>{
 for (const needle of ['has_sequence_privilege','has_function_privilege']) {
  const x=fixture(); const original=x.target.query;
  x.target.query=async q=>q.includes(needle)?(needle==='has_sequence_privilege'?{rows:[{name:'other_seq',privilege:'UPDATE'}]}:{rows:[{control:true,dangerous:true}]}):original(q);
  await assert.rejects(verifySandboxRecovery(x),/preserve pending state/);
 }
});

test('database creation privileges fail closed',async()=>{
 const x=fixture();const orig=x.target.query;x.target.query=async q=>q.includes('AS schema_usage')?{rows:[{connect:true,db_create:true,db_temp:false,schema_usage:true,schema_create:false,other_schema:false}]}:orig(q);
 await assert.rejects(verifySandboxRecovery(x),/preserve pending state/);
});

function separateFixture() {
 const x=fixture(); const originalTarget=x.target.query;
 x.receipt={version:2,sandboxClusterId:'7',productionClusterId:'1',sandboxId:'2',ownerId:'5',runtimeId:'6',productionId:'2',productionRoleId:'4',
   sandboxClusterFingerprint:createHash('sha256').update('7').digest('hex'),productionDatabaseFingerprint:hash(2),productionRoleFingerprint:hash(4)};
 x.admin.query=async q=>q.includes('pg_auth_members')?{rows:[]}:q.includes('FROM pg_catalog.pg_roles WHERE rolname=')?{rows:[{owner:'5',runtime:'6'}]}:{rows:[{cluster:'7',db:'7',name:'postgres',replica:false}]};
 x.production.query=async q=>q.includes('production_role')?{rows:[{production_role:true,sandbox_roles:false}]}:{rows:[{cluster:'1',db:'2',name:'prod',replica:false}]};
 x.target.query=async q=>q.includes('system_identifier')?{rows:[{cluster:'7',db:'2',owner:'5',name:'getprio_sandbox',replica:false}]}:originalTarget(q);
 return x;
}
test('separate cluster verification allows database OID overlap and retains marker hold',async()=>{
 assert.deepEqual(await verifySandboxRecovery(separateFixture()),{identityAndSchemaInvariantsVerified:true,tableAclVerified:true,safeToClear:false});
});
test('separate cluster verification rejects cluster drift, role collision and missing production role',async()=>{
 for (const bad of ['cluster','collision','role']) {
  const x=separateFixture();
  if (bad==='cluster') x.receipt.sandboxClusterFingerprint='0'.repeat(64);
  else x.production.query=async q=>q.includes('production_role')?{rows:[{production_role:bad!=='role',sandbox_roles:bad==='collision'}]}:{rows:[{cluster:'1',db:'2',name:'prod',replica:false}]};
  await assert.rejects(verifySandboxRecovery(x),/preserve pending state/);
 }
});

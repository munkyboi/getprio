"use strict";
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const { createHash } = require('node:crypto');
const { Client } = require('pg'); const { available, createFixture } = require('./helpers/sandbox-pg-fixture.cjs');
const { provisionSandbox } = require('../getprio-sandbox-provisioner.cjs');
const digest = (cluster, oid) => createHash('sha256').update(`${cluster}:${oid}`).digest('hex');
test('required fixture PostgreSQL tools are available', { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== '1' }, () => { assert.fail('Required fixture PostgreSQL tools unavailable.'); });
test('owner-only production access refuses database creation', async () => {
  const calls = []; const cluster='11', prod='22', role='33';
  const admin = { async query(sql) { calls.push(sql); if (sql.includes('current_database() AS database_name')) return {rows:[{cluster_id:cluster,database_id:'44',database_name:'postgres',replica:false}]};
    if (sql.includes('EXISTS (SELECT 1 FROM pg_roles')) return {rows:[{roles:false,database:false}]}; return {rows:[]}; } };
  const production = { async query(sql) {
    if (sql.includes('current_database() AS database_name')) return {rows:[{cluster_id:cluster,database_id:prod,database_name:'production',replica:false}]};
    if (sql.includes('SELECT oid::text AS id FROM pg_roles')) return {rows:[{id:role}]};
    return {rows:[{prod_connect:false,production_member:false,owner_prod_connect:true,owner_production_member:false}]};
  } };
  await assert.rejects(provisionSandbox({admin,production,productionDatabaseFingerprint:digest(cluster,prod),productionRoleFingerprint:digest(cluster,role),
    persistMarker:async()=>true,connectTarget:async()=>assert.fail('must not connect')}));
  assert.equal(calls.some((sql)=>sql.startsWith('CREATE DATABASE')),false);
});
test('new-only sandbox provisioning preserves the production fixture', { skip: !available, timeout: 240000 }, async (t) => {
  const { fixture, socket, port, user, admin, identify } = await createFixture(t);
  const production = new Client({ host:socket, port, database:'fixture_production', user, ssl:false });
  await production.connect();
  try {
    await identify();
    const prod = (await production.query(`SELECT current_database() AS name, (pg_control_system()).system_identifier::text AS cluster,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db,
      (SELECT oid::text FROM pg_roles WHERE rolname=current_user) AS role,
      current_setting('data_directory') AS directory, inet_server_addr() IS NULL AS unix_socket`)).rows[0];
    const adminCluster = (await admin.query('SELECT (pg_control_system()).system_identifier::text AS cluster')).rows[0].cluster;
    assert.equal(prod.name, 'fixture_production'); assert.equal(prod.unix_socket, true);
    assert.equal(prod.cluster, adminCluster); assert.equal(fs.realpathSync(prod.directory), fs.realpathSync(path.join(fixture,'data')));
    await production.query("CREATE TABLE synthetic_preserved (value text); INSERT INTO synthetic_preserved VALUES ('preserved')");
    let markers = 0;
    const args = { admin, production, productionDatabaseFingerprint:digest(prod.cluster,prod.db), productionRoleFingerprint:digest(prod.cluster,prod.role),
      persistMarker:async () => { await identify(); const fd = fs.openSync(path.join(fixture,'.provision-operation-pending'), fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW, 0o600);
        try { fs.writeFileSync(fd,'fixture pending\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } markers++; return true; },
      connectTarget:async (name) => { assert.equal(name,'getprio_sandbox'); const client = new Client({host:socket,port,database:name,user,ssl:false}); await client.connect(); return client; } };
    assert.deepEqual(await provisionSandbox(args), { pendingReview:true });
    assert.equal(markers,1); assert.equal((await production.query('SELECT value FROM synthetic_preserved')).rows[0].value,'preserved');
    const result = await admin.query(`SELECT (SELECT count(*)::int FROM pg_database WHERE datname='getprio_sandbox') AS databases,
      (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('getprio_sandbox_owner','getprio_sandbox_runtime') AND NOT rolcanlogin) AS roles`);
    assert.deepEqual(result.rows[0], {databases:1,roles:2});
    await assert.rejects(provisionSandbox(args), { message:'Sandbox provisioning failed; retain state for review.' });
    assert.equal(markers,1); assert.equal((await production.query('SELECT value FROM synthetic_preserved')).rows[0].value,'preserved');
  } finally { await production.end(); await admin.end(); }
});
test('wrong authority causes no DDL and PUBLIC production access holds before database creation', { skip: !available, timeout: 120000 }, async (t) => {
  const { fixture, socket, port, user, admin, identify } = await createFixture(t);
  const production = new Client({host:socket,port,database:'fixture_production',user,ssl:false});
  await production.connect();
  try {
    await identify();
    const prod = (await production.query(`SELECT current_database() AS name, (pg_control_system()).system_identifier::text AS cluster,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db,
      (SELECT oid::text FROM pg_roles WHERE rolname=current_user) AS role,
      current_setting('data_directory') AS directory, inet_server_addr() IS NULL AS unix_socket`)).rows[0];
    const adminCluster = (await admin.query('SELECT (pg_control_system()).system_identifier::text AS cluster')).rows[0].cluster;
    assert.equal(prod.name,'fixture_production'); assert.equal(prod.cluster,adminCluster); assert.equal(prod.unix_socket,true);
    assert.equal(fs.realpathSync(prod.directory),fs.realpathSync(path.join(fixture,'data')));
    let markers = 0;
    const args = {admin,production,productionDatabaseFingerprint:digest(prod.cluster,prod.db),productionRoleFingerprint:digest(prod.cluster,prod.role),
      persistMarker:async () => { await identify(); const fd=fs.openSync(path.join(fixture,'.provision-operation-pending'),fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
        try { fs.writeFileSync(fd,'fixture pending\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } markers++; return true; },
      connectTarget:async () => { throw new Error('must not connect'); }};
    await assert.rejects(provisionSandbox({...args, productionDatabaseFingerprint:'0'.repeat(64)}));
    assert.equal(markers,0);
    await assert.rejects(provisionSandbox({...args, persistMarker:async () => false}));
    const before = (await admin.query(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('getprio_sandbox_owner','getprio_sandbox_runtime')) AS roles`)).rows[0];
    assert.equal(before.roles,false);
    await identify(); await admin.query('GRANT CONNECT ON DATABASE fixture_production TO PUBLIC');
    await assert.rejects(provisionSandbox(args), {message:'Sandbox provisioning failed; retain state for review.'});
    assert.equal(markers,1);
    const state = (await admin.query(`SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname='getprio_sandbox') AS database,
      (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('getprio_sandbox_owner','getprio_sandbox_runtime') AND NOT rolcanlogin) AS roles`)).rows[0];
    assert.deepEqual(state,{database:false,roles:2});
  } finally { await production.end(); await admin.end(); }
});

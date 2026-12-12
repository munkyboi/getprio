'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { available, createFixture } = require('./helpers/sandbox-pg-fixture.cjs');
const { provisionSandbox } = require('../getprio-sandbox-provisioner.cjs');
const { verifySandboxRecovery } = require('../getprio-sandbox-recovery.cjs');
const fp = (cluster, oid) => createHash('sha256').update(`${cluster}:${oid}`).digest('hex');

test('required PostgreSQL fixture tools are available', { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== '1' }, () => {
  assert.fail('Required PostgreSQL fixture tools unavailable.');
});
test('separate-cluster recovery verifies actual schema and never clears the marker', { skip: !available, timeout:240000 }, async (t) => {
  const prodFixture=await createFixture(t), sandboxFixture=await createFixture(t);
  const production=new Client({host:prodFixture.socket,port:prodFixture.port,database:'fixture_production',user:prodFixture.user,ssl:false});
  await production.connect(); let target;
  try {
    await prodFixture.identify(); await sandboxFixture.identify();
    const prod=(await production.query(`SELECT (pg_control_system()).system_identifier::text AS cluster,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db,
      (SELECT oid::text FROM pg_roles WHERE rolname=current_user) AS role`)).rows[0];
    const sandbox=(await sandboxFixture.admin.query('SELECT (pg_control_system()).system_identifier::text AS cluster')).rows[0];
    assert.notEqual(prod.cluster,sandbox.cluster);
    await production.query("CREATE TABLE synthetic_preserved(value text); INSERT INTO synthetic_preserved VALUES ('preserved')");
    const marker=path.join(sandboxFixture.fixture,'.recovery-v2-pending');
    const connectTarget=async database=>{const client=new Client({host:sandboxFixture.socket,port:sandboxFixture.port,database,user:sandboxFixture.user,ssl:false});await client.connect();return client;};
    await provisionSandbox({admin:sandboxFixture.admin,production,clusterMode:'separate',
      sandboxClusterFingerprint:createHash('sha256').update(sandbox.cluster).digest('hex'),
      productionDatabaseFingerprint:fp(prod.cluster,prod.db),productionRoleFingerprint:fp(prod.cluster,prod.role),
      persistMarker:async()=>{await sandboxFixture.identify();const fd=fs.openSync(marker,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
        try { fs.writeFileSync(fd,'synthetic pending\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } return true;},connectTarget});
    target=await connectTarget('getprio_sandbox');
    const ids=(await sandboxFixture.admin.query(`SELECT
      (SELECT oid::text FROM pg_database WHERE datname='getprio_sandbox') AS db,
      (SELECT oid::text FROM pg_roles WHERE rolname='getprio_sandbox_owner') AS owner,
      (SELECT oid::text FROM pg_roles WHERE rolname='getprio_sandbox_runtime') AS runtime`)).rows[0];
    const receipt={version:2,sandboxClusterId:sandbox.cluster,productionClusterId:prod.cluster,sandboxId:ids.db,ownerId:ids.owner,
      runtimeId:ids.runtime,productionId:prod.db,productionRoleId:prod.role,sandboxClusterFingerprint:createHash('sha256').update(sandbox.cluster).digest('hex'),
      productionDatabaseFingerprint:fp(prod.cluster,prod.db),productionRoleFingerprint:fp(prod.cluster,prod.role)};
    assert.deepEqual(await verifySandboxRecovery({admin:sandboxFixture.admin,production,target,receipt}),
      {identityAndSchemaInvariantsVerified:true,tableAclVerified:true,safeToClear:false});
    assert.equal(fs.existsSync(marker),true);
    assert.equal((await production.query('SELECT value FROM synthetic_preserved')).rows[0].value,'preserved');
    await assert.rejects(verifySandboxRecovery({admin:sandboxFixture.admin,production,target,receipt:{...receipt,productionClusterId:sandbox.cluster}}));
    assert.equal(fs.existsSync(marker),true);
  } finally {
    if (target) await target.end();
    await production.end(); await sandboxFixture.admin.end(); await prodFixture.admin.end();
  }
});

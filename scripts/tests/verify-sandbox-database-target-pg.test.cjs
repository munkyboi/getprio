"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { available, createFixture } = require('./helpers/sandbox-pg-fixture.cjs');

test('database target verifier checks real disposable database and role identities', { skip: !available, timeout: 120000 }, async (t) => {
  const { socket, port, admin, identify } = await createFixture(t);
  try {
    await identify();
    await admin.query('CREATE ROLE fixture_target LOGIN');
    await identify();
    await admin.query('CREATE DATABASE fixture_target OWNER fixture_target');
    await identify();
    await admin.query('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO fixture_target');
    const ids = (await admin.query(`SELECT (pg_control_system()).system_identifier::text AS cluster,
      (SELECT oid::text FROM pg_database WHERE datname='fixture_target') AS sandbox,
      (SELECT oid::text FROM pg_database WHERE datname='fixture_production') AS production,
      (SELECT oid::text FROM pg_roles WHERE rolname='fixture_target') AS role`)).rows[0];
    const { verifyTarget } = await import('../verify-sandbox-database-target.mjs');
    const baseline = { clusterId: ids.cluster, databaseId: ids.sandbox, roleId: ids.role,
      productionClusterId: ids.cluster, productionDatabaseId: ids.production };
    const args = { environment: { NODE_ENV:'production', API_ENVIRONMENT:'sandbox', SANDBOX_ISOLATED_RUNTIME:'true',
      DEVELOPER_WEBHOOK_DISPATCH_ENABLED:'false', DATABASE_URL:'synthetic' }, release:'a'.repeat(40), loadBaseline:() => baseline,
      createClient:() => new Client({ host:socket, port, database:'fixture_target', user:'fixture_target', ssl:false }),
      verifyConnection: require('../../backend/src/services/sandboxPoolIdentity').verifySandboxConnection };
    // Database ownership grants CREATE; remove that capability before validation.
    await identify();
    await admin.query('REVOKE CREATE ON DATABASE fixture_target FROM fixture_target');
    await verifyTarget(args);
    await identify();
    await admin.query('ALTER ROLE fixture_target CREATEDB');
    await assert.rejects(verifyTarget(args), { message:'Sandbox database target verification failed.' });
    await identify();
    await admin.query('ALTER ROLE fixture_target NOCREATEDB');
    await assert.rejects(verifyTarget({ ...args, loadBaseline:() => ({ ...baseline, productionDatabaseId:ids.sandbox }) }));
  } finally { await admin.end(); }
});

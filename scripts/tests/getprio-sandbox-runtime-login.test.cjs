'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Client } = require('pg');
const { available, createFixture } = require('./helpers/sandbox-pg-fixture.cjs');
const { provisionRuntimeLogin } = require('../getprio-sandbox-runtime-login.cjs');
const hash = x => createHash('sha256').update(x).digest('hex');
const password = 'synthetic_password_0123456789_abcdefghijklmnopqrstuvwxyz';

test('rejects wrong sandbox identity before marking or creating a role', async () => {
  let marker = 0, writes = 0;
  const prod = { query: async () => ({ rows:[{ cluster:'11', db:'22', name:'production', replica:false }] }) };
  const admin = { query: async () => { writes++; return { rows:[{ cluster:'33', db:'44', name:'postgres', replica:false }] }; } };
  await assert.rejects(provisionRuntimeLogin({ admin, production:prod, password, runtimeId:'55',
    sandboxClusterFingerprint:hash('other'), productionDatabaseFingerprint:hash('11:22'), productionRoleFingerprint:hash('11:77'),
    persistMarker:async()=>{ marker++; return true; } }));
  assert.equal(marker, 0); assert.equal(writes, 1);
});

test('required PostgreSQL fixture tools are available', { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== '1' }, () => assert.fail('PostgreSQL fixture tools unavailable'));
test('new login inherits only the sandbox runtime role and leaves production untouched', { skip:!available, timeout:120000 }, async t => {
  const prod = await createFixture(t), sand = await createFixture(t);
  const production = new Client({ host:prod.socket, port:prod.port, database:'fixture_production', user:prod.user, ssl:false });
  await production.connect();
  try {
    await prod.identify(); await sand.identify();
    const productionId = (await production.query(`SELECT (pg_control_system()).system_identifier::text AS cluster,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db,
      (SELECT oid::text FROM pg_roles WHERE rolname=current_user) AS role`)).rows[0];
    const sandboxId = (await sand.admin.query('SELECT (pg_control_system()).system_identifier::text AS cluster')).rows[0];
    await sand.admin.query('CREATE ROLE getprio_sandbox_runtime NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS');
    const runtimeId = (await sand.admin.query("SELECT oid::text AS oid FROM pg_roles WHERE rolname='getprio_sandbox_runtime'")).rows[0].oid;
    const logging = await sand.admin.query("SELECT name,setting FROM pg_settings WHERE name=ANY($1::text[]) ORDER BY name", [['log_statement','log_min_duration_statement','log_parameter_max_length','log_parameter_max_length_on_error','log_min_error_statement','log_error_verbosity']]);
    let marked = 0;
    const result = await provisionRuntimeLogin({ admin:sand.admin, production, password, runtimeId,
      sandboxClusterFingerprint:hash(sandboxId.cluster), productionDatabaseFingerprint:hash(`${productionId.cluster}:${productionId.db}`),
      productionRoleFingerprint:hash(`${productionId.cluster}:${productionId.role}`), persistMarker:async()=>{marked++;return true;} });
    assert.equal(marked, 1); assert.equal(result.pendingReview, true); assert.match(result.loginRoleId,/^[1-9]\d*$/);
    assert.deepEqual((await sand.admin.query("SELECT name,setting FROM pg_settings WHERE name=ANY($1::text[]) ORDER BY name", [['log_statement','log_min_duration_statement','log_parameter_max_length','log_parameter_max_length_on_error','log_min_error_statement','log_error_verbosity']])).rows,logging.rows);
    const login = (await sand.admin.query("SELECT rolpassword FROM pg_authid WHERE rolname='getprio_sandbox_login'")).rows[0];
    assert.match(login.rolpassword,/^SCRAM-SHA-256\$4096:/); assert.notEqual(login.rolpassword,password);
    assert.equal((await production.query("SELECT count(*)::int AS count FROM pg_roles WHERE rolname='getprio_sandbox_login'")).rows[0].count,0);
    await assert.rejects(provisionRuntimeLogin({ admin:sand.admin, production, password, runtimeId,
      sandboxClusterFingerprint:hash(sandboxId.cluster), productionDatabaseFingerprint:hash(`${productionId.cluster}:${productionId.db}`),
      productionRoleFingerprint:hash(`${productionId.cluster}:${productionId.role}`), persistMarker:async()=>true }));
  } finally { await production.end(); await prod.admin.end(); await sand.admin.end(); }
});

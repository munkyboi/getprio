"use strict";
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
const bcrypt=require('bcryptjs'); const {Client}=require('pg');
const {available,createFixture}=require('../../scripts/tests/helpers/sandbox-pg-fixture.cjs');
const {createSandboxPasswordAuthority}=require('../src/services/sandboxPasswordAuthority');
test('required fixture PostgreSQL tools are available', {skip:available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== '1'},()=>{assert.fail('PostgreSQL tools unavailable');});
test('synthetic PostgreSQL authority enforces project, password, lock and committed revocation', {skip:!available, timeout:120000}, async(t)=>{
  const {fixture,socket,port,user,admin,identify}=await createFixture(t);
  const db=new Client({host:socket,port,database:'fixture_production',user,ssl:false}); await db.connect();
  try {
    await identify();
    const actual=(await db.query(`SELECT current_database() AS name, current_setting('data_directory') AS directory,
      inet_server_addr() IS NULL AS socket, (pg_control_system()).system_identifier::text AS cluster`)).rows[0];
    const cluster=(await admin.query('SELECT (pg_control_system()).system_identifier::text AS cluster')).rows[0].cluster;
    assert.equal(actual.name,'fixture_production'); assert.equal(actual.socket,true); assert.equal(actual.cluster,cluster);
    assert.equal(fs.realpathSync(actual.directory),fs.realpathSync(path.join(fixture,'data')));
    await db.query(`CREATE TABLE users (id bigint PRIMARY KEY, username text, email text, password_hash text,
      is_sandbox_test_account boolean, sandbox_test_account_expires_at timestamptz, account_locked_until timestamptz);
      CREATE TABLE developer_accounts (id bigint PRIMARY KEY,status text);
      CREATE TABLE developer_projects (id uuid PRIMARY KEY,developer_account_id bigint,status text);
      CREATE TABLE developer_project_test_accounts (developer_project_id uuid,user_id bigint,status text)`);
    const projectId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'; const password='synthetic-credential-123';
    const hash=await bcrypt.hash(password,4);
    await identify();
    await db.query(`INSERT INTO users VALUES (1,'sb_abcdefgh','sb-abcdefgh@test.getprio.invalid',$1,true,now()+interval '1 hour',NULL)`,[hash]);
    await db.query("INSERT INTO developer_accounts VALUES(1,'active')");
    await db.query("INSERT INTO developer_projects VALUES($1,1,'active')",[projectId]);
    await db.query("INSERT INTO developer_project_test_accounts VALUES($1,1,'active')",[projectId]);
    const auth=createSandboxPasswordAuthority({query:(sql,params)=>db.query(sql,params)});
    const input={projectId,identifier:'sb_abcdefgh',password};
    assert.deepEqual(await auth(input),{projectId,userId:'1'});
    assert.equal(await auth({...input,projectId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'}),null);
    assert.equal(await auth({...input,password:'wrong'}),null);
    await identify(); await db.query("UPDATE users SET account_locked_until=now()+interval '1 hour' WHERE id=1");
    assert.equal(await auth(input),null);
    await identify(); await db.query("UPDATE users SET account_locked_until=NULL WHERE id=1; UPDATE developer_project_test_accounts SET status='revoked' WHERE user_id=1");
    assert.equal(await auth(input),null);
  } finally { await db.end(); await admin.end(); }
});

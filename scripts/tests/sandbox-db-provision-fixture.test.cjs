"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const { spawnSync } = require("node:child_process");
const { Client } = require("pg"); const { orderedMigrationFiles } = require("../helpers/migration-order.cjs"); const { provisionFixture, BASE, SOCKET_BASE } = require("../sandbox-db-provision-fixture.cjs");
const { available, createFixture } = require("./helpers/sandbox-pg-fixture.cjs");
test("required fixture PostgreSQL tools are available", { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== "1" }, () => { assert.fail("Required fixture PostgreSQL tools unavailable."); });
test("refuses nonfixture and invalid targets before database access", async () => {
  await assert.rejects(provisionFixture({ fixture: "/tmp", port: 55432 }), /retain fixture/);
  await assert.rejects(provisionFixture({ fixture: "/tmp", port: -1 }), /retain fixture/);
});
test("provisions only an owned isolated cluster and preserves existing identities on retry", { skip: !available, timeout: 240000 }, async (t) => {
  const { fixture, socket, port, user, admin, identify } = await createFixture(t);
  try {
    const result = await provisionFixture({ fixture, socket, port }); assert.equal(result.pendingReview, true); assert.ok(fs.existsSync(path.join(fixture, ".sandbox-provision-pending")));
    const state = await admin.query(`SELECT d.oid::text AS oid, r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
      has_database_privilege(r.oid, d.oid, 'CONNECT') AS sandbox_connect,
      has_database_privilege(r.oid, 'fixture_production', 'CONNECT') AS production_connect,
      has_database_privilege(r.oid, d.oid, 'CREATE') AS sandbox_create
      FROM pg_database d JOIN pg_roles r ON r.rolname = 'fixture_sandbox_runtime' WHERE d.datname = 'fixture_sandbox'`);
    assert.equal(state.rows.length, 1); const before = state.rows[0];
    assert.deepEqual([before.rolcanlogin, before.rolsuper, before.rolcreatedb, before.rolcreaterole, before.sandbox_connect, before.production_connect, before.sandbox_create], [false, false, false, false, true, false, false]);
    await assert.rejects(provisionFixture({ fixture, socket, port }));
    const after = await admin.query("SELECT oid::text AS oid FROM pg_database WHERE datname = 'fixture_sandbox'"); assert.equal(after.rows[0].oid, before.oid);
    const target = new Client({ host: socket, port, database: "fixture_sandbox", user, ssl: false }); await target.connect();
    try {
      const migrationCount = (await target.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n;
      assert.equal(migrationCount, orderedMigrationFiles(path.resolve(__dirname, "../../database/migrations")).length);
      await target.query("SET ROLE fixture_sandbox_runtime");
      const privileges = await target.query("SELECT has_table_privilege(current_user, 'sandbox_authorization_projection', 'INSERT') AS projection_insert, has_table_privilege(current_user, 'developer_api_profiles', 'INSERT') AS profile_insert, has_column_privilege(current_user, 'users', 'password_hash', 'SELECT') AS password_read");
      assert.deepEqual([privileges.rows[0].projection_insert, privileges.rows[0].profile_insert, privileges.rows[0].password_read], [true, true, false]);
      const project = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", key = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
      await target.query("INSERT INTO sandbox_project_identity(project_id) VALUES ($1)", [project]);
      await target.query("INSERT INTO sandbox_actor_identity(actor_user_id) VALUES (1)");
      await target.query("INSERT INTO sandbox_authorization_projection(key_id, project_id, actor_user_id) VALUES ($1,$2,1)", [key, project]);
      const profile = await target.query("INSERT INTO developer_api_profiles(developer_project_id,environment,slug,display_name,created_by_user_id) VALUES ($1,'sandbox','fixture','Fixture',1) RETURNING id", [project]);
      const queue = await target.query("INSERT INTO developer_api_queues(developer_api_profile_id,slug,display_name) VALUES ($1,'main','Main') RETURNING id", [profile.rows[0].id]);
      const ticket = await target.query("INSERT INTO developer_api_tickets(developer_project_id,environment,developer_api_profile_id,developer_api_queue_id,ticket_number,sequence,verification_code) VALUES ($1,'sandbox',$2,$3,'Q001',1,'ABCDEF12') RETURNING id", [project, profile.rows[0].id, queue.rows[0].id]);
      await target.query("INSERT INTO developer_api_ticket_events(developer_project_id,environment,developer_api_profile_id,developer_api_queue_id,developer_api_ticket_id,event_type,resource_version,source) VALUES ($1,'sandbox',$2,$3,$4,'ticket.issued',1,'fixture')", [project, profile.rows[0].id, queue.rows[0].id, ticket.rows[0].id]);
      await assert.rejects(target.query("SELECT password_hash FROM users"), (error) => error.code === "42501");
      await assert.rejects(target.query("CREATE TABLE prohibited_fixture(id int)"), (error) => error.code === "42501");

    } finally { await target.end(); }
  } finally { await admin.end(); }
});

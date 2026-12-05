"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const { spawnSync } = require("node:child_process");
const { Client } = require("pg"); const { orderedMigrationFiles } = require("../helpers/migration-order.cjs"); const { provisionFixture, BASE, SOCKET_BASE } = require("../sandbox-db-provision-fixture.cjs");
const bin = process.env.GETPRIO_FIXTURE_PG_BIN || "/opt/homebrew/opt/postgresql@18/bin";
const available = ["initdb", "pg_ctl", "psql", "postgres"].every(name => fs.existsSync(path.join(bin, name))) && process.getuid?.() !== 0;
test("required fixture PostgreSQL tools are available", { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== "1" }, () => { assert.fail("Required fixture PostgreSQL tools unavailable."); });
function run(name, args) { return spawnSync(path.join(bin, name), args, { encoding: "utf8", timeout: 120000, env: { PATH: process.env.PATH, HOME: os.homedir(), LC_ALL: "C" } }); }
test("refuses nonfixture and invalid targets before database access", async () => {
  await assert.rejects(provisionFixture({ fixture: "/tmp", port: 55432 }), /retain fixture/);
  await assert.rejects(provisionFixture({ fixture: "/tmp", port: -1 }), /retain fixture/);
});
test("provisions only an owned isolated cluster and preserves existing identities on retry", { skip: !available, timeout: 240000 }, async (t) => {
  if (!fs.existsSync(BASE)) fs.mkdirSync(BASE, { mode: 0o700 });
  const baseStat = fs.lstatSync(BASE); assert.equal(baseStat.uid, process.getuid()); assert.equal(baseStat.mode & 0o077, 0);
  const fixture = fs.mkdtempSync(path.join(BASE, "fixture-")); const data = path.join(fixture, "data");
  fs.writeFileSync(path.join(fixture, ".owned-sandbox-cluster"), "owned-synthetic-postgres-v1", { mode: 0o600 });
  if (!fs.existsSync(SOCKET_BASE)) fs.mkdirSync(SOCKET_BASE, { mode: 0o700 });
  const socket = fs.mkdtempSync(path.join(SOCKET_BASE, "s-"));
  const port = 55432, user = os.userInfo().username; let clusterId;
  t.diagnostic(`Owned fixture: ${fixture}; socket: ${socket}`);
  assert.equal(run("initdb", ["-D", data, "-A", "trust", "--no-instructions"]).status, 0);
  t.after(() => {
    const status = run("pg_ctl", ["-D", data, "status"]);
    if (status.status === 3) return; // Owned cluster is already stopped.
    assert.equal(status.status, 0, "Fixture status uncertain; retained without stopping.");
    const check = run("psql", ["-X", "-q", "-A", "-t", "-h", socket, "-p", String(port), "-U", user, "-d", "postgres", "-c", "SELECT current_setting('data_directory') || '|' || (pg_control_system()).system_identifier::text"]);
    assert.equal(check.status, 0, "Fixture identity unavailable; retained without stopping.");
    const [actualData, actualCluster] = check.stdout.trim().split("|");
    assert.ok(clusterId && actualCluster === clusterId && fs.realpathSync(actualData) === fs.realpathSync(data), "Fixture identity mismatch; retained without stopping.");
    const stopped = run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]); assert.equal(stopped.status, 0, stopped.stderr);
    // Retain the owned fixture and pending marker for independent review.
  });
  const boot = run("pg_ctl", ["-D", data, "-l", path.join(fixture, "log"), "-o", `-c listen_addresses='' -c unix_socket_directories='${socket}' -p ${port}`, "-w", "start"]); assert.equal(boot.status, 0, boot.stderr);
  const admin = new Client({ host: socket, port, database: "postgres", user, ssl: false }); await admin.connect();
  try {
    const identify = async () => {
      const result = await admin.query("SELECT current_database() AS database, current_setting('data_directory') AS data_directory, inet_server_addr() IS NULL AS unix_socket, (pg_control_system()).system_identifier::text AS cluster_id");
      assert.equal(result.rows.length, 1); const value = result.rows[0];
      assert.equal(value.database, "postgres"); assert.equal(value.unix_socket, true);
      assert.equal(fs.realpathSync(value.data_directory), fs.realpathSync(data));
      assert.match(value.cluster_id, /^[1-9][0-9]*$/);
      if (clusterId) assert.equal(value.cluster_id, clusterId); else clusterId = value.cluster_id;
    };
    await identify();
    await admin.query("CREATE DATABASE fixture_production");
    await identify();
    await admin.query("REVOKE CONNECT ON DATABASE fixture_production FROM PUBLIC");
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
      // Synthetic second project verifies application-level project scoping, not DB RLS.
      const otherProject = "cccccccc-cccc-cccc-cccc-cccccccccccc";
      await target.query("INSERT INTO sandbox_project_identity(project_id) VALUES ($1)", [otherProject]);
      await target.query("INSERT INTO developer_api_profiles(developer_project_id,environment,slug,display_name,created_by_user_id) VALUES ($1,'sandbox','other','Other',1)", [otherProject]);
      await identify();
      await admin.query("ALTER ROLE fixture_sandbox_runtime LOGIN");
      await identify();
      await admin.query("GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO fixture_sandbox_runtime");
      const ids = await admin.query("SELECT (pg_control_system()).system_identifier::text AS cluster, (SELECT oid::text FROM pg_database WHERE datname='fixture_sandbox') AS sandbox, (SELECT oid::text FROM pg_database WHERE datname='fixture_production') AS production, (SELECT oid::text FROM pg_roles WHERE rolname='fixture_sandbox_runtime') AS role");
      const childCode = `
        const assert = require('node:assert/strict'); const { createRequire } = require('node:module');
        const backend = createRequire(${JSON.stringify(path.resolve(__dirname, '../../backend/package.json'))});
        const { Pool } = backend('pg'); const express = backend('express');
        const envPath = backend.resolve('./src/config/env.js');
        require.cache[envPath] = { id: envPath, filename: envPath, loaded: true, exports: {} };
        const { createSandboxVerifiedPool } = backend('./src/services/sandboxVerifiedPool');
        const raw = new Pool({host:${JSON.stringify(socket)},port:${port},database:'fixture_sandbox',user:'fixture_sandbox_runtime',ssl:false});
        const baseline = {clusterId:${JSON.stringify(ids.rows[0].cluster)},databaseId:${JSON.stringify(ids.rows[0].sandbox)},roleId:${JSON.stringify(ids.rows[0].role)},productionClusterId:${JSON.stringify(ids.rows[0].cluster)},productionDatabaseId:${JSON.stringify(ids.rows[0].production)},expiresAt:Date.now()+60000};
        const verified = createSandboxVerifiedPool({pool:raw,loadBaseline:async()=>baseline});
        backend('./src/config/db').bindSandboxPool(verified);
        const router = backend('./src/routes/developerApiRoutes').createSandboxDeveloperApiRouter({authenticate:(req,_res,next)=>{req.apiKey={id:'dddddddd-dddd-dddd-dddd-dddddddddddd',projectId:req.headers['x-fixture-project'],environment:'sandbox',scopes:['profiles:read','profiles:write'],profileAccess:'all',profileSlugs:[],createdByUserId:1};next()}});
        const app=express();app.use(express.json());app.use('/v1',router);app.use((err,_req,res,_next)=>res.status(err.statusCode||500).json({code:err.code}));
        (async()=>{const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});try{
          const base='http://127.0.0.1:'+server.address().port;
          const read=async project=>{const r=await fetch(base+'/v1/profiles',{headers:{'x-fixture-project':project}});assert.equal(r.status,200);return await r.text()};
          const own=await read(${JSON.stringify(project)});assert.match(own,/fixture/);assert.doesNotMatch(own,/other/);
          const other=await read(${JSON.stringify(otherProject)});assert.match(other,/other/);assert.doesNotMatch(other,/fixture/);
          const r=await fetch(base+'/v1/profiles/other',{method:'PATCH',headers:{'x-fixture-project':${JSON.stringify(project)},'content-type':'application/json','idempotency-key':'synthetic-key-1'},body:JSON.stringify({display_name:'Not allowed'})});assert.equal(r.status,404);
        } finally {await new Promise(resolve=>server.close(resolve));await verified.end()}})().catch(()=>{console.error('Synthetic router assertion failed');process.exitCode=1});`;
      const child = spawnSync(process.execPath, ["-e", childCode], { cwd: path.resolve(__dirname, "../.."), encoding: "utf8", timeout: 60000, env: { PATH: process.env.PATH, HOME: os.homedir(), NODE_PATH: process.env.NODE_PATH || "", SANDBOX_ISOLATED_RUNTIME: "true" } });
      assert.equal(child.status, 0, child.stderr);

    } finally { await target.end(); }
  } finally { await admin.end(); }
});

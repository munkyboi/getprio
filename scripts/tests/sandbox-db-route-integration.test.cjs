"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const { spawnSync } = require("node:child_process");
const { Client } = require("pg"); const { provisionFixture } = require("../sandbox-db-provision-fixture.cjs");
const { available, createFixture } = require("./helpers/sandbox-pg-fixture.cjs");
test("required fixture PostgreSQL tools are available", { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== "1" }, () => { assert.fail("Required fixture PostgreSQL tools unavailable."); });
test("sandbox router isolates profiles across projects", { skip: !available, timeout: 240000 }, async (t) => {
  const { fixture, socket, port, user, admin, identify } = await createFixture(t);
  try {
    await provisionFixture({ fixture, socket, port });
    const target = new Client({ host: socket, port, database: "fixture_sandbox", user, ssl: false }); await target.connect();
    try {
      await target.query("SET ROLE fixture_sandbox_runtime");
      const project = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      await target.query("INSERT INTO sandbox_project_identity(project_id) VALUES ($1)", [project]);
      await target.query("INSERT INTO sandbox_actor_identity(actor_user_id) VALUES (1)");
      await target.query("INSERT INTO developer_api_profiles(developer_project_id,environment,slug,display_name,created_by_user_id) VALUES ($1,'sandbox','fixture','Fixture',1)", [project]);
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

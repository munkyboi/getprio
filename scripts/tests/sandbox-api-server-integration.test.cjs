"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { available, createFixture } = require('./helpers/sandbox-pg-fixture.cjs');
const { provisionFixture } = require('../sandbox-db-provision-fixture.cjs');

test('required fixture PostgreSQL tools are available', { skip: available || process.env.REQUIRE_SANDBOX_FIXTURE_PG !== '1' }, () => { assert.fail('Required fixture PostgreSQL tools unavailable.'); });

test('actual sandbox entrypoint serves its router through an isolated pool', { skip: !available, timeout: 240000 }, async (t) => {
  // Binding does not send data to or modify an existing listener. Refuse if busy.
  await new Promise((resolve, reject) => { const probe = net.createServer(); probe.once('error', reject); probe.listen(5051, '127.0.0.1', () => probe.close(resolve)); });
  const { fixture, socket, port, admin, identify } = await createFixture(t);
  try {
    await provisionFixture({ fixture, socket, port });
    await identify(); await admin.query('ALTER ROLE fixture_sandbox_runtime LOGIN');
    await identify(); await admin.query('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO fixture_sandbox_runtime');
    const ids = (await admin.query(`SELECT (pg_control_system()).system_identifier::text AS cluster,
      (SELECT oid::text FROM pg_database WHERE datname='fixture_sandbox') AS sandbox,
      (SELECT oid::text FROM pg_database WHERE datname='fixture_production') AS production,
      (SELECT oid::text FROM pg_roles WHERE rolname='fixture_sandbox_runtime') AS role`)).rows[0];
    const childCode = `
      const assert=require('node:assert/strict'); const {createRequire}=require('node:module');
      const backend=createRequire(${JSON.stringify(path.resolve(__dirname, '../../backend/package.json'))});
      const pg=backend('pg'); const express=backend('express');
      const baseline={clusterId:${JSON.stringify(ids.cluster)},databaseId:${JSON.stringify(ids.sandbox)},roleId:${JSON.stringify(ids.role)},productionClusterId:${JSON.stringify(ids.cluster)},productionDatabaseId:${JSON.stringify(ids.production)},expiresAt:Date.now()+60000};
      const basePath=backend.resolve('./src/services/sandboxBaseline.js');
      require.cache[basePath]={id:basePath,filename:basePath,loaded:true,exports:{loadSandboxBaseline:()=>baseline}};
      const transport=backend.resolve('./src/services/sandboxKeyTransport.js');
      require.cache[transport]={id:transport,filename:transport,loaded:true,exports:{createSandboxKeyClient:()=>async()=>({id:'dddddddd-dddd-dddd-dddd-dddddddddddd',projectId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',createdByUserId:'1',environment:'sandbox',scopes:['profiles:read'],profileAccess:'all',profileSlugs:[]})}};
      class FixturePool extends pg.Pool { constructor(){super({host:${JSON.stringify(socket)},port:${port},database:'fixture_sandbox',user:'fixture_sandbox_runtime',ssl:false})} }
      delete process.env.NODE_PATH;
      const {startSandboxApi}=backend('./src/sandboxApiServer.js');
      (async()=>{ const running=await startSandboxApi({environment:process.env,uid:process.getuid(),release:'a'.repeat(40),Pool:FixturePool,Client:pg.Client,express});
        try { assert.deepEqual(running.server.address().address,'127.0.0.1');
          const preflight=await fetch('http://127.0.0.1:5051/v1/profiles',{method:'OPTIONS',headers:{origin:'https://developers.getprio.online','access-control-request-method':'GET','access-control-request-headers':'authorization'}});
          assert.equal(preflight.status,204); assert.equal(preflight.headers.get('access-control-allow-origin'),'https://developers.getprio.online');
          const denied=await fetch('http://127.0.0.1:5051/v1/profiles',{method:'OPTIONS',headers:{origin:'https://untrusted.invalid','access-control-request-method':'GET'}}); assert.equal(denied.status,403);
          const response=await fetch('http://127.0.0.1:5051/v1/profiles',{headers:{authorization:'Bearer gpk_sbx_fixture'}});
          assert.equal(response.status,200); assert.equal(response.headers.get('ratelimit-limit') !== null,true);
        } finally { await running.close(); }
      })().catch(()=>{console.error('Synthetic sandbox entrypoint assertion failed');process.exit(1)});`;
    const child = spawnSync(process.execPath, ['-e', childCode], { cwd:path.resolve(__dirname, '../..'), encoding:'utf8', timeout:60000,
      env:{ PATH:process.env.PATH, HOME:process.env.HOME, NODE_PATH:process.env.NODE_PATH || '', NODE_ENV:'production',
        API_ENVIRONMENT:'sandbox', SANDBOX_ISOLATED_RUNTIME:'true', DEVELOPER_WEBHOOK_DISPATCH_ENABLED:'false',
        DATABASE_URL:'postgres://fixture@127.0.0.1/synthetic', JWT_SECRET:'A'.repeat(40), CSRF_SECRET:'B'.repeat(40),
        MFA_ENCRYPTION_SECRET:'C'.repeat(40), MFA_RECOVERY_PEPPER:'D'.repeat(40), DEVELOPER_API_KEY_PEPPER:'E'.repeat(40),
        DEVELOPER_WEBHOOK_ENCRYPTION_KEY:'F'.repeat(40), MOBILE_QR_BASE_URL:'https://app.example.invalid', SANDBOX_KEY_SOCKET_PATH:'/synthetic', SANDBOX_CONTROL_TOKEN:'synthetic' } });
    assert.equal(child.status, 0, child.stderr);
  } finally { await admin.end(); }
});

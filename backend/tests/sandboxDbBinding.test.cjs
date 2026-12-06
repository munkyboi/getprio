"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const root = path.resolve(__dirname, "../src");
function run(mode) {
  const typescriptPath = mode.endsWith("-ts") ? require.resolve("typescript", { paths: [root] }) : null;
  const script = `
  const assert = require('node:assert/strict'); const Module = require('node:module');
  const original = Module._load; let created = 0; let checks = 0; let calls = [];
  const isTs = ${JSON.stringify(mode)}.endsWith("-ts");
  if (isTs) { const ts = require(${JSON.stringify(typescriptPath)}); const fs = require("node:fs"); require.extensions[".ts"] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file,"utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,file); }
  const row = { cluster_id:'11',database_id:'22',role_id:'33',rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false,replica:false,can_create:false,inherited_elevated:false };
  const client = { async query(sql) { if (String(sql).includes('pg_control_system')) { checks++; return { rows:[row] }; } calls.push(sql); return {rows:[]}; }, release() {} };
  class FakePool { constructor() { created++; } async connect() { return client; } async query(sql) { calls.push(sql); return {rows:[]}; } async end() {} }
  Module._load = function(name, parent, main) { if(name==='pg') return {Pool:FakePool}; if(name==='./env' && (parent.filename.endsWith('/config/db.js') || parent.filename.endsWith('/config/db.ts'))) return {}; if(name==='./databaseSsl' && (parent.filename.endsWith('/config/db.js') || parent.filename.endsWith('/config/db.ts'))) return {createDatabasePoolConfig:()=>({})}; return original.apply(this,arguments); };
  const db = require(${JSON.stringify(path.join(root, "config/db"))} + (isTs ? ".ts" : ".js"));
  (async()=>{ if (${JSON.stringify(mode)}.startsWith('sandbox')) {
    assert.equal(created,0); assert.throws(()=>db.pool.query,/not bound/); assert.throws(()=>db.bindSandboxPool({}),/refused/);
    const {createSandboxVerifiedPool}=require(${JSON.stringify(path.join(root, "services/sandboxVerifiedPool.js"))});
    const baseline = {clusterId:'11',databaseId:'22',roleId:'33',productionClusterId:'11',productionDatabaseId:'44',expiresAt:Date.now()+60000};
    const wrapper = createSandboxVerifiedPool({pool:new FakePool(),loadBaseline:async()=>baseline}); db.bindSandboxPool(wrapper);
    assert.equal(db.default.pool,wrapper); assert.equal(typeof db.pool.query,"function"); assert.throws(()=>db.bindSandboxPool(wrapper),/refused/);
    await db.pool.query('one'); await db.withTransaction(async(c)=>{await c.query('two')});
    assert.equal(checks,2); assert.deepEqual(calls,['one','BEGIN','two','COMMIT']);
  } else { assert.equal(created,1); assert.ok(db.pool instanceof FakePool); assert.throws(()=>db.bindSandboxPool({}),/refused/); await db.pool.query('work'); assert.deepEqual(calls,['work']); }
  })().catch(e=>{console.error(e);process.exitCode=1});`;
  return spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { PATH: process.env.PATH, SANDBOX_ISOLATED_RUNTIME: mode.startsWith("sandbox") ? "true" : "false" } });
}
for (const mode of ["sandbox-js", "production-js", "sandbox-ts", "production-ts"]) test(`${mode} DB binding uses the intended pool`, () => { const child = run(mode); assert.equal(child.status, 0, child.stderr); });

"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const { spawnSync } = require("node:child_process"); const path = require("node:path");
function run(failure) {
  const target = path.resolve(__dirname, "../src/services/sandboxAccountService.js");
  const code = `const assert=require('node:assert/strict'), Module=require('node:module'), old=Module._load, steps=[];
  Module._load=function(name,parent,main){if(parent.filename===${JSON.stringify(target)}){
    if(name==='./sandboxAccountControlPlane')return{createSandboxAccountControlPlane:()=>{steps.push('control');return async()=>{steps.push('readiness');if(${JSON.stringify(failure)}==='readiness')throw Error('private');return null}}};
    if(name==='./sandboxAccountTransport')return{createSandboxAccountHandler:()=>{steps.push('handler');return ()=>{}}};
    if(name==='./sandboxKeyListener')return{startSandboxKeyListener:async()=>{steps.push('listen');if(${JSON.stringify(failure)}==='listener')throw Error('private');return {server:{}}}};
  }return old.apply(this,arguments)};
  const {startSandboxAccountService}=require(${JSON.stringify(target)});(async()=>{const options={preflight:async()=>{steps.push('preflight');return ${JSON.stringify(failure)}!=='preflight'}};
    if(${JSON.stringify(failure)}){await assert.rejects(startSandboxAccountService(options),e=>e.message==='Sandbox account service unavailable.');}
    else{await startSandboxAccountService(options)}
    const expected=${JSON.stringify(failure)}==='preflight'?['preflight']:${JSON.stringify(failure)}==='readiness'?['preflight','control','readiness']:['preflight','control','readiness','handler','listen'];assert.deepEqual(steps,expected);
  })().catch(()=>process.exitCode=1);`;
  return spawnSync(process.execPath, ["-e", code], { encoding: "utf8", timeout: 5000 });
}
for (const failure of ["", "preflight", "readiness", "listener"]) test(`service startup ${failure || "succeeds after readiness"}`, () => { const result = run(failure); assert.equal(result.status, 0, result.stderr); });

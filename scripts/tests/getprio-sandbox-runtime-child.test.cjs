'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('runtime child returns only the synthetic role ID and fails closed', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sandbox-runtime-child-'));
  try {
    const scripts=path.join(root,'scripts'), backend=path.join(root,'backend');
    fs.mkdirSync(scripts); fs.mkdirSync(path.join(backend,'node_modules/pg'),{recursive:true}); fs.mkdirSync(path.join(backend,'src/services'),{recursive:true});
    fs.writeFileSync(path.join(backend,'package.json'),'{}');
    fs.writeFileSync(path.join(backend,'node_modules/pg/index.js'),'exports.Client=class Client {}');
    fs.writeFileSync(path.join(backend,'src/services/sandboxKeyControlPlane.js'),"exports.createPrimaryClientFactory=()=>()=>({connect:async()=>{},end:async()=>{}})");
    fs.writeFileSync(path.join(scripts,'sandbox-provision-client.cjs'),"exports.createSandboxProvisionClient=()=>({connect:async()=>{},end:async()=>{}})");
    fs.writeFileSync(path.join(scripts,'getprio-sandbox-runtime-login.cjs'),"exports.provisionRuntimeLogin=async v=>v.password==='synthetic-secret'?{loginRoleId:'42',pendingReview:true}:{pendingReview:false}");
    fs.copyFileSync(path.join(__dirname,'../getprio-sandbox-runtime-child.cjs'),path.join(scripts,'getprio-sandbox-runtime-child.cjs'));
    fs.copyFileSync(path.join(__dirname,'../sandbox-operator-module-guard.cjs'),path.join(scripts,'sandbox-operator-module-guard.cjs'));
    const input={adminUrl:'synthetic',productionUrl:'synthetic',loginPassword:'synthetic-secret',receipt:{runtimeId:'1'}};
    const run=value=>spawnSync(process.execPath,[path.join(scripts,'getprio-sandbox-runtime-child.cjs')],{cwd:root,input:JSON.stringify(value),encoding:'utf8',timeout:10000});
    const good=run(input); assert.equal(good.status,0); assert.equal(good.stdout,'{"loginRoleId":"42"}');
    assert.doesNotMatch(good.stdout,/synthetic-secret/);
    const bad=run({...input,loginPassword:'invalid'}); assert.notEqual(bad.status,0); assert.equal(bad.stdout,'');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('module guard refuses an ancestor dependency outside the checkout', () => {
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'sandbox-runtime-guard-'));
  try {
    const root=path.join(parent,'checkout'), scripts=path.join(root,'scripts'), backend=path.join(root,'backend');
    fs.mkdirSync(scripts,{recursive:true}); fs.mkdirSync(backend); fs.writeFileSync(path.join(backend,'package.json'),'{}');
    const external=path.join(parent,'node_modules/pg'); fs.mkdirSync(external,{recursive:true});
    const marker=path.join(parent,'executed');
    fs.writeFileSync(path.join(external,'index.js'),`require('node:fs').writeFileSync(${JSON.stringify(marker)},'unsafe')`);
    for (const name of ['getprio-sandbox-runtime-child.cjs','sandbox-operator-module-guard.cjs']) fs.copyFileSync(path.join(__dirname,'..',name),path.join(scripts,name));
    const result=spawnSync(process.execPath,[path.join(scripts,'getprio-sandbox-runtime-child.cjs')],{cwd:root,input:'{}',encoding:'utf8',timeout:10000});
    assert.notEqual(result.status,0); assert.equal(fs.existsSync(marker),false);
  } finally { fs.rmSync(parent,{recursive:true,force:true}); }
});

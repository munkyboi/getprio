require('tsx/cjs');
const test=require('node:test'),assert=require('node:assert/strict');
const {isLocalPoolPreviewEnabled,resourceQueueClientEnabled}=require('../src/vendor/localPreviewEligibility.ts');
const {queueIntakeMode,resourceQueueBlockReason}=require('../src/vendor/queueIntakeMode.ts');
test('local preview needs explicit demo opt-in, a dev or explicit local build, and exact loopback host',()=>{
 const allowed=['localhost','127.0.0.1','[::1]'];
 const rejected=['','::1','LOCALHOST','localhost.evil.test','127.0.0.2','0.0.0.0','vendor.getprio.online','vendor.localhost'];
 for(const dev of [false,true])for(const localSurfaces of [undefined,'0','1','true'])for(const localPoolDemo of [undefined,'0','1','true'])for(const hostname of [...allowed,...rejected]){
  assert.equal(isLocalPoolPreviewEnabled({dev,localSurfaces,localPoolDemo,hostname}),Boolean((dev||localSurfaces==='1')&&localPoolDemo==='1'&&allowed.includes(hostname)),JSON.stringify({dev,localSurfaces,localPoolDemo,hostname}));
 }
});
test('deployed Vendor uses only scoped server-selected resource capability and ready setup for intake',()=>{
 const resource={scope:{tenantSlug:'berdugo',locationSlug:'ayala'},type:'resource',capabilities:{simple:true,resource:true,workflow:false},readiness:{resource:{ready:true}}};
 const base={hostname:'vendor.getprio.online',localPreviewEnabled:false,tenantSlug:'berdugo',locationSlug:'ayala',queueType:resource};
 const mode=(options,setupReady=true)=>{
  const selected={...base,...options};
  const input={optedIn:resourceQueueClientEnabled(selected),queueType:selected.queueType,tenantSlug:selected.tenantSlug,locationSlug:selected.locationSlug,entitlementTenantSlug:selected.tenantSlug,loaded:true,entitlements:{queueSystemAccess:true},setup:{scope:`${selected.tenantSlug}:${selected.locationSlug}`,ready:setupReady}};
  return [queueIntakeMode(input),resourceQueueBlockReason(input)];
 };
 assert.deepEqual(mode({}),['resource',null]);
 assert.deepEqual(mode({},false),['blocked','setup']);
 assert.deepEqual(mode({queueType:{...resource,readiness:{resource:{ready:false}}}}),['blocked','setup']);
 assert.deepEqual(mode({queueType:{...resource,capabilities:{...resource.capabilities,resource:false}}}),['blocked','capability']);
 assert.deepEqual(mode({queueType:{...resource,type:'simple'}}),['legacy',null]);
 assert.deepEqual(mode({queueType:{...resource,scope:{tenantSlug:'other',locationSlug:'ayala'}}}),['loading',null]);
 assert.deepEqual(mode({queueType:null}),['loading',null]);
 assert.equal(resourceQueueClientEnabled({...base,hostname:''}),false);
 assert.equal(resourceQueueClientEnabled({...base,locationSlug:'other'}),false);
 const page=require('node:fs').readFileSync(require('node:path').resolve(__dirname,'../src/pages/VendorDashboardPage.tsx'),'utf8');
 assert.match(page,/optedIn: resourceClientEnabled/);
});
test('loopback Vendor keeps the explicit preview guard even when server selects Resource',()=>{
 const resource={scope:{tenantSlug:'berdugo',locationSlug:'ayala'},type:'resource',capabilities:{resource:true}};
 for(const hostname of ['localhost','127.0.0.1','[::1]']){
  const selected={hostname,tenantSlug:'berdugo',locationSlug:'ayala',queueType:resource};
  assert.equal(resourceQueueClientEnabled({...selected,localPreviewEnabled:false}),false);
  assert.equal(resourceQueueClientEnabled({...selected,localPreviewEnabled:true}),true);
 }
 for(const hostname of ['vendor.localhost','127.0.0.2','0.0.0.0','::1']){
  assert.equal(resourceQueueClientEnabled({hostname,tenantSlug:'berdugo',locationSlug:'ayala',queueType:resource,localPreviewEnabled:false}),false);
 }
 assert.equal(resourceQueueClientEnabled({hostname:'vendor.getprio.online',tenantSlug:'berdugo',locationSlug:'ayala',queueType:resource,localPreviewEnabled:true}),true);
});
test('built production hooks render enabled only in explicit local profile and keep DTO validation',{skip:process.env.GETPRIO_LOCAL_PREVIEW_BROWSER_EVIDENCE!=='1'},()=>{
 const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
 const report=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../../output/approved-palette-20261025/local-preview-build-results.json'),'utf8'));
 for(const [file,hash] of Object.entries(report.sourceHashes))assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.resolve(__dirname,'../..',file))).digest('hex'),hash,`stale evidence ${file}`);
 assert.equal(report.cases.length,4);
 for(const row of report.cases){assert.deepEqual(row.errors,[]);assert.equal(row.buildDev,false);assert.equal(row.enabled,row.expected);assert.equal(row.localMode,row.expected);if(!row.expected)assert.equal(row.resourceRequests,0);else{assert.ok(row.resourceRequests>0);assert.equal(row.status,row.invalidScope?'error':'success');}}
});

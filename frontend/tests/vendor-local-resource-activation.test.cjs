require('tsx/cjs');
const test=require('node:test'),assert=require('node:assert/strict'),React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
global.React=React;
const {prepareResourceActivation,submitResourceActivation}=require('../src/vendor/resourceActivationCommand.ts');
const {LocalResourceActivation,failedRevisionAfterActivationError}=require('../src/vendor/LocalResourceActivation.tsx');
const {ApiError}=require('../src/api/client.ts');
const configuration={version:'config-7',trackingAvailable:false,pools:[{id:'13',name:'Court 1',tracking_enabled:false,archived_at:null}],requirements:[],services:[],localActivation:{capability:'local-resource-activation-v1',available:true,pools:[{poolId:'13',poolRevision:'pool-2',status:'ready',blockReason:null}]}};
test('a definitive rate limit clears the failed revision guard while setup errors keep it',()=>{
 const currentRevision='config-7:pool-2';
 assert.equal(failedRevisionAfterActivationError(new ApiError('Too many requests',429),currentRevision),null);
 assert.equal(failedRevisionAfterActivationError(new ApiError('Configuration changed',409),currentRevision),currentRevision);
 assert.equal(failedRevisionAfterActivationError(new ApiError('Invalid setup',422),currentRevision),currentRevision);
});
test('production tracking flag or blocked local setup never grants activation',()=>{
 assert.throws(()=>prepareResourceActivation({version:'v',trackingAvailable:false},'13','club','mandaue','key'),/not ready/);
 const blocked={...configuration,localActivation:{...configuration.localActivation,pools:[{poolId:'13',poolRevision:'pool-2',status:'blocked',blockReason:{code:'POLICY_REQUIRED',message:'Save an explicit policy first.'}}]}};
 assert.throws(()=>prepareResourceActivation(blocked,'13','club','mandaue','key'),/Save an explicit policy first/);
});
test('activation is an explicit scoped revision-checked POST and retry preserves the same frozen body/key',async()=>{
 const original=global.fetch,calls=[];let failed=true;
 global.fetch=async(url,request)=>{calls.push({url,request});return {ok:!failed,status:failed?503:200,json:async()=>failed?{message:'outcome unknown'}:configuration};};
 try{
  const attempt=prepareResourceActivation(configuration,'13','club','mandaue','same-key');
  await assert.rejects(submitResourceActivation('session',attempt),/outcome unknown/);
  const changed={...configuration,version:'config-8'};assert.equal(changed.version,'config-8');failed=false;await submitResourceActivation('session',attempt);
  assert.equal(calls.length,2);for(const call of calls){assert.match(call.url,/vendor\/tenant\/club\/locations\/mandaue\/resources\/13\/activate$/);assert.equal(call.request.method,'POST');assert.equal(call.request.credentials,'include');assert.equal(call.request.headers['Idempotency-Key'],'same-key');assert.deepEqual(JSON.parse(call.request.body),{expectedPoolRevision:'pool-2',configurationVersion:'config-7'});}
 }finally{global.fetch=original;}
});
test('a definitive rate limit can start a fresh activation with a new key',async()=>{
 const original=global.fetch,keys=[];let rateLimited=true;
 global.fetch=async(_url,request)=>{
  keys.push(request.headers['Idempotency-Key']);
  return {ok:!rateLimited,status:rateLimited?429:200,json:async()=>rateLimited?{message:'Rate limited'}:configuration};
 };
 try{
  const first=prepareResourceActivation(configuration,'13','club','mandaue','first-key');
  await assert.rejects(submitResourceActivation('session',first),error=>error instanceof ApiError&&error.status===429);
  assert.equal(failedRevisionAfterActivationError(new ApiError('Rate limited',429),'config-7:pool-2'),null);
  rateLimited=false;
  const next=prepareResourceActivation(configuration,'13','club','mandaue','next-key');
  await submitResourceActivation('session',next);
  assert.deepEqual(keys,['first-key','next-key']);
 }finally{global.fetch=original;}
});
test('ready pool exposes a per-pool confirmation entry without activating during render',()=>{
 const props={poolId:'13',tenant:'club',location:'mandaue',token:'session',disabled:false,onBusy:()=>assert.fail(),onChanged:()=>assert.fail(),onRefresh:()=>assert.fail()};
 const ready=renderToStaticMarkup(React.createElement(LocalResourceActivation,{...props,configuration}));assert.match(ready,/Enable tracking for Court 1/);assert.doesNotMatch(ready,/disabled=""/);
 const missing=renderToStaticMarkup(React.createElement(LocalResourceActivation,props));assert.match(missing,/disabled=""/);assert.match(missing,/unavailable for this location/);assert.doesNotMatch(missing,/preview/);
 const readOnly=renderToStaticMarkup(React.createElement(LocalResourceActivation,{...props,configuration,disabled:true}));assert.match(readOnly,/disabled=""/);
 const blocked={...configuration,localActivation:{...configuration.localActivation,pools:[{poolId:'13',poolRevision:'pool-2',status:'blocked',blockReason:{code:'SERVICE_POLICY_SETUP_REQUIRED',message:'Save a service policy first.'}}]}};
 const blockedHtml=renderToStaticMarkup(React.createElement(LocalResourceActivation,{...props,configuration:blocked}));assert.match(blockedHtml,/Save a service policy first/);assert.match(blockedHtml,/disabled=""/);
});
test('pool activation label allows long unbroken names to wrap within a mobile card',()=>{
 const longName='Court'.repeat(24);
 const named={...configuration,pools:[{...configuration.pools[0],name:longName}]};
 const html=renderToStaticMarkup(React.createElement(LocalResourceActivation,{configuration:named,poolId:'13',tenant:'club',location:'mandaue',token:'session',disabled:false,onBusy:()=>assert.fail(),onChanged:()=>assert.fail(),onRefresh:()=>assert.fail()}));
 assert.match(html,new RegExp(`Enable tracking for ${longName}`));
 assert.match(html,/v:w-full/);
 assert.match(html,/v:min-w-0/);
 assert.match(html,/v:whitespace-normal/);
 assert.match(html,/v:\[overflow-wrap:anywhere\]/);
 assert.match(html,/v:h-auto/);
 assert.match(html,/v:min-h-11/);
});

test('an idle activation owner can stay mounted without exposing a hidden pool action',()=>{
 const html=renderToStaticMarkup(React.createElement(LocalResourceActivation,{configuration,poolId:'13',tenant:'club',location:'mandaue',token:'session',disabled:false,visible:false,onBusy:()=>assert.fail(),onChanged:()=>assert.fail(),onRefresh:()=>assert.fail()}));assert.equal(html,'');
});

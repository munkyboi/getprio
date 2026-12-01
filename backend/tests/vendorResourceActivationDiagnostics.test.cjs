const test=require('node:test');
const assert=require('node:assert/strict');
const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');

const configuration=(mode='automatic',minutes=30,extras=[])=>({
 labels:{service:'Service',resources:'Resources',duration:'Duration',extras:'Extras'},
 assignment:{mode,allocationIdentity:mode==='named'?'named_member':'pooled_capacity'},
 duration:{mode:'fixed',visible:true,baseMinutes:minutes,minCount:1,maxCount:1,stepCount:1,defaultCount:1},
 extras,execution:{resourceStart:'together',extraStart:'with_parent',extraContainment:'within_parent',selectedExtraResolution:'explicit_required'}
});
const row=(id,pool,config=configuration())=>({id,name:`Service ${id}`,pool_id:pool,units_required:1,capacity:2,tracking_enabled:pool==='14',archived_at:null,active_members:2,configuration:config});
const pool=(id)=>({id,revision:1,capacity:2,tracking_enabled:false,archived_at:null});

function fixture(byLocation,workflow={mode:'linear',stages:[]}){
 const service=loadModuleWithMocks(require.resolve('../src/services/vendorResourceActivationService'),{
  '../config/db':{},'../repositories/resourceLedger':{},'../repositories/queueCommandReceipt':{},
  './securityAuditService':{},'./queueEvents':{},
  './vendorQueueTransactionService':{readAuthorizedVendorQueueActor:async()=>({tenantMemberships:[{role:'owner'}]})},
  './permissions':{userHasPermission:()=>true},
  './queueWorkflowService':{read:async()=>workflow}
 });
 const client={query:async(sql,args)=>{
  if(sql.includes('SELECT t.id FROM tenants'))return{rows:[{id:args[0]}]};
  if(sql.includes("to_regclass('public.queue_plan_command_receipts')"))return{rows:[{receipts:true,audit_ready:true,tracking_supported:true}]};
  if(sql.includes('SELECT s.id::text'))return{rows:byLocation[args[1]]||[]};
  if(sql.includes('SELECT 1 FROM service_resource_requirements')||sql.includes('SELECT 1 FROM resource_allocations')||sql.includes('SELECT 1 FROM booking_v4_reservations'))return{rows:[]};
  if(sql.includes('to_regclass(format'))return{rows:[{available:true}]};
  throw Error(`Unexpected query ${sql}`);
 }};
 return {service,client};
}

test('activation diagnostics identify the scoped mapped service while retaining the original block contract',async()=>{
 const saved={NODE_ENV:process.env.NODE_ENV,VENDOR_RESOURCE_ACTIVATION_ENABLED:process.env.VENDOR_RESOURCE_ACTIVATION_ENABLED,VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES:process.env.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES};
 process.env.NODE_ENV='production';process.env.VENDOR_RESOURCE_ACTIVATION_ENABLED='1';process.env.VENDOR_RESOURCE_ACTIVATION_PRODUCTION_SCOPES='';
 try{
  const {service,client}=fixture({'10':[row('1','13')],'20':[row('2','13',null)],'30':[row('3','14')]});
  const scope=locationId=>({tenantId:'1',locationId,actorUserId:'7'});
  const ready=await service.describe(client,scope('10'),[pool('13')]);
  const missing=await service.describe(client,scope('20'),[pool('13')]);
  const unmapped=await service.describe(client,scope('30'),[pool('13')]);
  assert.equal(ready.pools[0].status,'ready');assert.equal(ready.pools[0].blockReason,null);
  const block=missing.pools[0].blockReason;
  assert.equal(block.code,'SERVICE_POLICY_SETUP_REQUIRED');
  assert.equal(block.message,'Save an explicit service policy with ready required extras for a mapped service before enabling tracking.');
  assert.deepEqual(block.diagnostic,{reasonCode:'SERVICE_POLICY_NOT_CONFIGURED',serviceId:'2',serviceName:'Service 2'});
  assert.equal(unmapped.pools[0].status,'blocked');
  assert.deepEqual(unmapped.pools[0].blockReason,{code:block.code,message:block.message});
 }finally{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

test('activation diagnostics distinguish named members, required extras, duration, workflow and invalid policy without changing eligibility',async()=>{
 const examples=[
  {name:'named members',rows:[{...row('1','13',configuration('named')),active_members:0}],reasonCode:'NAMED_RESOURCES_UNAVAILABLE'},
  {name:'required extra',rows:[row('1','13',configuration('automatic',30,[{serviceId:'2',selection:'required'}])),row('2','14',null)],reasonCode:'REQUIRED_EXTRA_NOT_READY'},
  {name:'required extra duration',rows:[row('1','13',configuration('automatic',30,[{serviceId:'2',selection:'required'}])),row('2','14',configuration('automatic',60))],reasonCode:'REQUIRED_EXTRA_DURATION_EXCEEDS_PARENT'},
  {name:'invalid duration policy',rows:[row('1','13',{...configuration(),duration:{...configuration().duration,baseMinutes:0}})],reasonCode:'INVALID_DURATION_POLICY'},
  {name:'invalid quantity',rows:[{...row('1','13'),units_required:3}],reasonCode:'RESOURCE_REQUIREMENT_INVALID'},
  {name:'workflow',rows:[row('1','13')],workflow:{mode:'multi_station',stages:[]},reasonCode:'WORKFLOW_SERVICE_NOT_READY'}
 ];
 for(const example of examples){
  const {service,client}=fixture({'10':example.rows},example.workflow);
  const block=await service.blocker(client,{tenantId:'1',locationId:'10'},pool('13'),example.rows);
  assert.equal(block.code,'SERVICE_POLICY_SETUP_REQUIRED',example.name);
  assert.equal(block.diagnostic.reasonCode,example.reasonCode,example.name);
  assert.equal(block.diagnostic.serviceId,'1',example.name);
 }
});

test('malformed persisted workflow stages retain the original blocker without a diagnostic or exception',async()=>{
 const original={code:'SERVICE_POLICY_SETUP_REQUIRED',message:'Save an explicit service policy with ready required extras for a mapped service before enabling tracking.'};
 for(const stages of [[null],[undefined],[{}],[{serviceIds:null}],[42]]){
  const {service,client}=fixture({'10':[row('1','13')]},{mode:'multi_station',stages});
  const block=await service.blocker(client,{tenantId:'1',locationId:'10'},pool('13'),[row('1','13')]);
  assert.deepEqual(block,original);
 }
});

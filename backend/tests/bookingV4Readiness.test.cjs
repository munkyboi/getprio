const {test}=require('node:test');
const assert=require('node:assert/strict');
const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');

const configuration=(mode='named')=>({labels:{service:'Service',resources:'Resources',duration:'Duration',extras:'Extras'},assignment:{mode,allocationIdentity:mode==='named'?'named_member':'pooled_capacity'},duration:{mode:'fixed',visible:false,baseMinutes:30,minCount:1,maxCount:1,stepCount:1,defaultCount:1},extras:[],execution:{resourceStart:'together',extraStart:'with_parent',extraContainment:'within_parent',selectedExtraResolution:'explicit_required'}});
const members=Array.from({length:4},(_,index)=>({id:`member-${index+1}`,name:`Barber ${index+1}`,isActive:true,archivedAt:null}));
const service=(id,name,mode='named',ready=true)=>({id,name,assignmentPolicy:{mode},durationPolicy:{baseMinutes:30,minCount:1,maxCount:1,stepCount:1,defaultCount:1,visible:false,revision:'2'},resourceReady:ready,quantityMax:1,resourceMembers:mode==='named'?members:[],extras:[]});
const row=(id,slug,mode='named',overrides={})=>({id,name:id==='1'?'Signature Skin Fade':'Court rental',slug,pool_id:id,units_required:1,capacity:4,tracking_enabled:true,archived_at:null,active_members:4,configuration:configuration(mode),...overrides});
const scope=(tenantId,locationId)=>({tenantId:String(tenantId),locationId:String(locationId)});
const fixture=()=>{
 const contexts=new Map([
   ['6:6',{type:'resource',rows:[row('1','signature-skin-fade')],services:[service('1','Signature Skin Fade')]}],
   ['5:5',{type:'resource',rows:[row('6','pickleball-court-rental'),row('7','unready-court','automatic',{tracking_enabled:false}),row('8','missing-policy','automatic',{configuration:null})],services:[service('6','Court rental'),service('7','Unready court','automatic',false)]}],
   ['5:6',{type:'resource',rows:[row('9','automatic-service','automatic',{active_members:0})],services:[service('9','Automatic service','automatic')]}],
   ['6:7',{type:'simple',rows:[row('1','signature-skin-fade')],services:[service('1','Signature Skin Fade')]}],
   ['6:8',{type:'resource',rows:[row('1','signature-skin-fade','named',{active_members:0})],services:[service('1','Signature Skin Fade')]}],
   ['6:9',{type:'resource',rows:[row('1','signature-skin-fade')],services:[service('1','Signature Skin Fade')],workflow:'multi_station'}],
   ['6:10',{type:'resource',rows:[row('1','signature-skin-fade')],services:[service('1','Signature Skin Fade')],bookingEnabled:false}],
 ]);
 const queries=[];
 const context=key=>contexts.get(key)||{type:'simple',rows:[],services:[]};
 const client={query:async(sql,values)=>{
   queries.push(sql);
   const data=context(`${values?.[0]}:${values?.[1]}`);
   if(sql.includes('JOIN service_resource_requirements'))return{rows:data.rows};
   if(sql.includes('AS pricing_basis'))return{rows:data.services.map(s=>({id:s.id,manual_payment_required:false,price_amount_cents:45000,location_price_amount_cents:null,currency:'PHP',pricing_basis:'flat_per_booking',service_updated_at:'2026-12-01',location_updated_at:'2026-12-01'}))};
   throw Error(`Unexpected query: ${sql}`);
 }};
 const v4=loadModuleWithMocks(require.resolve('../src/services/bookingSelectionServiceV4'),{
   './queueTypeService':{execution:async(_client,s)=>{const data=context(`${s.tenantId}:${s.locationId}`);return{type:data.type,capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:data.bookingEnabled!==false}}}};}},
   './queueSelectionCaptureV4':{readCatalog:async(_client,s)=>{const data=context(`${s.tenantId}:${s.locationId}`);return{workflow:{mode:data.workflow||'linear',stages:[]},catalogRevision:'a'.repeat(64),services:data.services};}},
   './entitlementAdmissionService':{admit:async()=>({allowed:true})}
 });
 return{v4,client,queries};
};
async function flagged(value,run){const old=process.env.BOOKING_SELECTION_V4_ENABLED;try{if(value===undefined)delete process.env.BOOKING_SELECTION_V4_ENABLED;else process.env.BOOKING_SELECTION_V4_ENABLED=value;await run();}finally{if(old===undefined)delete process.env.BOOKING_SELECTION_V4_ENABLED;else process.env.BOOKING_SELECTION_V4_ENABLED=old;}}
async function productionScopes(value,run){
 const previous={NODE_ENV:process.env.NODE_ENV,BOOKING_SELECTION_V4_ENABLED:process.env.BOOKING_SELECTION_V4_ENABLED,BOOKING_SELECTION_V4_PRODUCTION_SCOPES:process.env.BOOKING_SELECTION_V4_PRODUCTION_SCOPES};
 try{process.env.NODE_ENV='production';process.env.BOOKING_SELECTION_V4_ENABLED='1';if(value===undefined)delete process.env.BOOKING_SELECTION_V4_PRODUCTION_SCOPES;else process.env.BOOKING_SELECTION_V4_PRODUCTION_SCOPES=value;await run();}
 finally{for(const [key,old]of Object.entries(previous)){if(old===undefined)delete process.env[key];else process.env[key]=old;}}
}

test('global flag remains default off and performs no readiness query',async()=>{
 const {v4,client,queries}=fixture();
 await flagged(undefined,async()=>{assert.equal((await v4.catalog(client,scope(6,6))).enabled,false);await assert.rejects(v4.quote(client,scope(6,6),{}),{code:'BOOKING_V4_NOT_ENABLED'});});
 assert.equal(queries.length,0);
});

test('current production scope list restricts a ready second vendor until explicit generic rollout',async()=>{
 const {v4,client,queries}=fixture();
 await productionScopes('6:6',async()=>{
   assert.equal((await v4.catalog(client,scope(6,6))).enabled,true);
   const before=queries.length;
   assert.deepEqual(await v4.catalog(client,scope(5,5)),{contractVersion:4,enabled:false,services:[]});
   assert.equal(queries.length,before);
   await assert.rejects(v4.quote(client,scope(5,5),{}),{code:'BOOKING_V4_NOT_ENABLED'});
   await assert.rejects(v4.slots(client,scope(5,5),{date:'2030-12-01'}),{code:'BOOKING_V4_NOT_ENABLED'});
 });
 await productionScopes('',async()=>{
   assert.equal((await v4.catalog(client,scope(5,5))).enabled,true);
   assert.equal((await v4.catalog(client,scope(6,7))).enabled,false);
 });
});

test('missing or malformed production scopes fail closed while an explicit list stays exact',async()=>{
 const {v4,client,queries}=fixture();
 for(const value of [undefined,'6:6,','6:6,6:6','6:6, 5:5','6:*','01:6','6:06','6:6\n5:5','9223372036854775808:6',Array.from({length:65},(_,i)=>`${i+1}:6`).join(',')]){
   await productionScopes(value,async()=>{
     assert.equal((await v4.catalog(client,scope(6,6))).enabled,false,String(value));
     await assert.rejects(v4.quote(client,scope(6,6),{}),{code:'BOOKING_V4_NOT_ENABLED'});
   });
 }
 assert.equal(queries.length,0);
 await productionScopes('6:6,5:5',async()=>{
   assert.equal(v4.scopeAllowed(scope(6,6)),true);
   assert.equal(v4.scopeAllowed(scope(5,5)),true);
   assert.equal(v4.scopeAllowed(scope(6,7)),false);
   assert.equal(v4.scopeAllowed({tenantId:'6',locationId:'9223372036854775808'}),false);
 });
});

test('ready locations on different vendors expose named services without numeric allowlists',async()=>{
 const {v4,client}=fixture();
 await flagged('1',async()=>{
   for(const s of [scope(6,6),scope(5,5)]){
     const catalog=await v4.catalog(client,s);assert.equal(catalog.enabled,true);assert.equal(catalog.services.length,1);
     assert.equal(catalog.services[0].assignment,'named');assert.equal(catalog.services[0].resources.length,4);
     assert.deepEqual(catalog.resourceServiceIds,[s.tenantId==='6'?'1':'6']);
   }
 });
});

test('automatic pooled service is ready without named members when tracking and policy are valid',async()=>{
 const {v4,client}=fixture();
 await flagged('1',async()=>{const catalog=await v4.catalog(client,scope(5,6));assert.equal(catalog.enabled,true);assert.deepEqual(catalog.resourceServiceSlugs,['automatic-service']);assert.equal(catalog.services[0].assignment,'automatic');assert.deepEqual(catalog.services[0].resources,[]);});
});

test('simple, untracked, unsupported workflow and unentitled locations remain ordinary and reject V4 commands',async()=>{
 const {v4,client}=fixture();
 await flagged('1',async()=>{
   for(const s of [scope(6,7),scope(6,8),scope(6,9),scope(6,10)]){
     assert.equal((await v4.catalog(client,s)).enabled,false);
     for(const command of [()=>v4.slots(client,s,{date:'2030-12-01'}),()=>v4.quote(client,s,{}),()=>v4.capturePlan(client,s,{})])
       await assert.rejects(command(),{code:'BOOKING_V4_NOT_ENABLED'});
   }
 });
});

test('mixed location exposes only ready service and rejects an unready service before pricing/capture',async()=>{
 const {v4,client,queries}=fixture();
 await flagged('1',async()=>{
   const s=scope(5,5),catalog=await v4.catalog(client,s);
   assert.deepEqual(catalog.resourceServiceIds,['6']);assert.deepEqual(catalog.resourceServiceSlugs,['pickleball-court-rental']);
   assert.deepEqual(catalog.services.map(item=>item.id),['6']);
   const before=queries.length;
   await assert.rejects(v4.quote(client,s,{selectionContractVersion:4,serviceSelections:[{serviceId:'7'}]}),{code:'BOOKING_V4_NOT_ENABLED'});
   assert.ok(!queries.slice(before).some(sql=>sql.includes('AS pricing_basis')));
 });
});

test('ordinary booking uses the ready-service set and V4 create denies an unready scope before any write',async()=>{
 const calls=[];
 const v4={enabled:()=>true,readiness:async(_client,s)=>{calls.push(`ready:${s.locationId}`);return s.locationId==='6'?{rows:[{id:'1',slug:'signature-skin-fade'}]}:{rows:[]};},assertEnabled(){},assertReady:async(_client,s)=>{calls.push(`assert:${s.locationId}`);if(s.locationId!=='6')throw Object.assign(new Error('Unavailable'),{code:'BOOKING_V4_NOT_ENABLED',statusCode:409});},commandHash:()=> 'hash',readReceipt:async()=>null};
 const booking=loadModuleWithMocks(require.resolve('../src/services/bookingService'),{
   './bookingSelectionServiceV4':v4,
   './platformMaintenanceService':{assertNewIntake:async()=>{}},
   '../config/db':{pool:{query:async sql=>{if(sql.includes('SELECT id FROM users'))return{rows:[{id:1}]};throw Error('Unexpected database write or query');}}},
   '../repositories/tenants':{findTenantBySlug:async()=>({_id:6,publicProfileEnabled:true,vendorApprovalStatus:'approved'})},
   '../repositories/storeLocations':{findLocationByTenantAndSlug:async(_id,slug)=>({_id:slug==='main'?6:7,isActive:true})},
   '../repositories/vendorServices':{normalizeServiceSlug:value=>value,findServiceByTenantAndSlug:async()=>({_id:1,slug:'signature-skin-fade',isActive:true,durationMinutes:30})},
   '../repositories/locationServices':{findLocationServiceByLocationAndServiceId:async()=>({isActive:true})},
   '../repositories/bookings':{}
 });
 const base={tenantSlug:'berdugo',serviceSlug:'signature-skin-fade',scheduledStartAt:'2030-12-01T10:00:00.000Z'};
 const id=require.resolve('../src/services/bookingSelectionServiceV4'),original=require.cache[id];
 try{
   require.cache[id]={id,filename:id,loaded:true,exports:v4};
   await assert.rejects(booking.createCustomerBooking({user:{_id:1},body:{...base,locationSlug:'other'}}),{message:'Booking verification is required before submitting this request.'});
   await assert.rejects(booking.createCustomerBooking({user:{_id:1},body:{...base,locationSlug:'main'}}),{code:'BOOKING_RESOURCE_SELECTION_REQUIRED'});
   await assert.rejects(booking.createCustomerBooking({user:{_id:1},body:{...base,locationSlug:'other',selectionContractVersion:4}}),{code:'BOOKING_V4_NOT_ENABLED'});
   v4.readReceipt=async()=>({booking:{_id:'existing-v4-booking'}});
   assert.equal((await booking.createCustomerBooking({user:{_id:1},body:{...base,locationSlug:'other',selectionContractVersion:4}}))._id,'existing-v4-booking');
 }finally{if(original)require.cache[id]=original;else delete require.cache[id];}
 assert.deepEqual(calls,['ready:7','ready:6','assert:7']);
});

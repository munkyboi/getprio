const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');

const modulePath=require.resolve('../src/services/resourceBookingPriceAdmission');
const scope={tenantId:'6',locationId:'7'};
const policy={id:'27',durationPolicy:{baseMinutes:60,revision:'2'}};
const version=()=>createHash('sha256').update(JSON.stringify([policy.id,policy.durationPolicy])).digest('hex');
const offering=()=>({service_id:'27',slug:'court',name:'Court',pricing_basis:'flat_per_booking',effective_unit_cents:45000,currency:'PHP',
  confirmed_basis:'flat_per_booking',confirmed_unit_cents:45000,confirmed_currency:'PHP',confirmed_duration_version:version()});

async function withFlags(enabled,scopes,run){
 const keys=['BOOKING_SELECTION_V4_ENABLED','BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED','BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES','NODE_ENV'];
 const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
 try{process.env.BOOKING_SELECTION_V4_ENABLED='1';process.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED=enabled;
   if(scopes===undefined)delete process.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES;else process.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES=scopes;
   process.env.NODE_ENV='test';await run();}
 finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
}

test('confirmation enforcement requires exact canonical scopes and defaults off',async()=>{
 const guard=require('../src/services/resourceBookingPriceAdmission');
 await withFlags('0','6:7',async()=>assert.equal(guard.enforcedFor(scope),false));
 for(const value of [undefined,'','6:*','06:7','6:07','6:7,6:7','6:7,','6:7\n8:9','9223372036854775808:7'])
   await withFlags('1',value,async()=>{assert.equal(guard.enforcedFor(scope),false,String(value));assert.equal(guard.couldApplyToTenant('6'),false);});
 await withFlags('1','6:7,8:9',async()=>{
   assert.equal(guard.enforcedFor(scope),true);
   assert.equal(guard.couldApplyToTenant('6'),true);
   assert.equal(guard.couldApplyToTenant('5'),false);
   assert.equal(guard.enforcedFor({tenantId:'6',locationId:'8'}),false);
 });
});

test('OTP branch lock is scoped, defaults off, and precedes the price check',async()=>{
 const guard=require('../src/services/resourceBookingPriceAdmission');
 const queries=[];
 const client={query:async(sql,values)=>{queries.push({sql,values});return{rows:[{id:'7'}]};}};
 await withFlags('0','6:7',async()=>guard.lockScope(client,scope));
 assert.equal(queries.length,0);
 await withFlags('1','6:8',async()=>guard.lockScope(client,scope));
 assert.equal(queries.length,0);
 await withFlags('1','6:7',async()=>guard.lockScope(client,scope));
 assert.equal(queries.length,1);
 assert.match(queries[0].sql,/store_locations[\s\S]*FOR NO KEY UPDATE/u);
 assert.deepEqual(queries[0].values,['6','7']);
});

test('bulk confirmation status accepts intentional flat and invalidates changed effective price, basis and duration',async()=>{
 let row=offering(),reads=0;
 const guard=loadModuleWithMocks(modulePath,{'../repositories/resourceBookingPriceConfirmations':{readResourceOfferings:async()=>{reads++;return[row];}}});
 const raw={services:[policy]};
 await withFlags('1','6:7',async()=>{
   assert.equal((await guard.statuses({},scope,raw)).get('27').confirmed,true);
   row={...row,effective_unit_cents:50000};assert.equal((await guard.statuses({},scope,raw)).get('27').confirmed,false);
   row={...row,effective_unit_cents:45000,pricing_basis:'per_selected_resource_duration_unit'};assert.equal((await guard.statuses({},scope,raw)).get('27').confirmed,false);
   row={...row,pricing_basis:'flat_per_booking'};policy.durationPolicy={baseMinutes:30,revision:'3'};
   assert.equal((await guard.statuses({},scope,raw)).get('27').confirmed,false);
   row={...row,pricing_basis:'per_selected_resource_duration_unit',confirmed_basis:'per_selected_resource_duration_unit',confirmed_duration_version:version()};
   assert.equal((await guard.statuses({},scope,raw)).get('27').confirmed,true);
   assert.equal(reads,5);
 });
});

test('selected root and extra must both have current confirmation',async()=>{
 const guard=require('../src/services/resourceBookingPriceAdmission');
 const selections=[{serviceId:'27',resources:[{extras:[{serviceId:'28'}]}]}];
 const status=new Map([['27',{confirmed:true}],['28',{confirmed:false}]]);
 assert.throws(()=>guard.assertSelected(status,selections),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED',statusCode:409});
 status.set('28',{confirmed:true});assert.doesNotThrow(()=>guard.assertSelected(status,selections));
 assert.doesNotThrow(()=>guard.assertSelected(null,selections));
});

test('catalog keeps the root only when required extras are confirmed and hides unconfirmed optional extras',()=>{
 const guard=require('../src/services/resourceBookingPriceAdmission');
 const raw={services:[{id:'27',name:'Court',extras:[{serviceId:'28',selectionRequirement:'required'},{serviceId:'29',selectionRequirement:'optional'}]}]};
 const current=new Map([['27',{confirmed:true}],['28',{confirmed:false}],['29',{confirmed:false}]]);
 const ids=new Set(['27']);
 assert.deepEqual(guard.catalogOfferings(raw,ids,current).blockedServices,[{id:'27',name:'Court',reasonCode:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'}]);
 current.set('28',{confirmed:true});
 const available=guard.catalogOfferings(raw,ids,current);
 assert.deepEqual(available.blockedServices,[]);
 assert.deepEqual(available.services[0].extras,[{serviceId:'28',selectionRequirement:'required'}]);
 assert.equal(raw.services[0].extras.length,2);
});

test('guarded Resource location rejects legacy booking, while Simple and flag-off locations keep parity',async()=>{
 let queueType='resource',reads=0,row=offering();
 const guard=loadModuleWithMocks(modulePath,{
   '../repositories/resourceBookingPriceConfirmations':{readResourceOfferings:async()=>{reads++;return[row];}},
   './queueTypeService':{execution:async()=>({type:queueType,capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:true}}}})},
   './queueSelectionCaptureV4':{readCatalog:async()=>({workflow:{mode:'linear'},services:[policy]})}
 });
 await withFlags('0','6:7',async()=>guard.assertLegacyAllowed({},scope,['court']));
 assert.equal(reads,0);
 await withFlags('1','6:7',async()=>{
   queueType='simple';await guard.assertLegacyAllowed({},scope,['court']);assert.equal(reads,0);
   queueType='resource';await guard.assertLegacyAllowed({},scope,['ordinary']);
   await assert.rejects(guard.assertLegacyAllowed({},scope,['court']),{code:'BOOKING_RESOURCE_SELECTION_REQUIRED'});
   row={...row,confirmed_unit_cents:0};
   await assert.rejects(guard.assertLegacyAllowed({},scope,['court']),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   await guard.assertLegacyAllowed({}, {tenantId:'6',locationId:'8'}, ['court']);
 });
});

test('V4 catalog blocks unconfirmed offering and quote rejects it before capture',async()=>{
 const service={id:'27',name:'Court',slug:'court',assignmentPolicy:{mode:'named'},durationPolicy:{baseMinutes:60,minCount:1,maxCount:3,stepCount:1,defaultCount:1,visible:true,revision:'2'},resourceReady:true,quantityMax:2,resourceMembers:[],extras:[]};
 const raw={workflow:{mode:'linear'},catalogRevision:'a'.repeat(64),services:[service]};
 const policyVersion=createHash('sha256').update(JSON.stringify([service.id,service.durationPolicy])).digest('hex');
 let confirmation=null,captured=0;
 const priceRow={id:'27',price_amount_cents:45000,location_price_amount_cents:null,currency:'PHP',pricing_basis:'flat_per_booking',service_updated_at:'a',location_updated_at:'a'};
 const client={query:async sql=>{
   if(sql.includes('LEFT JOIN resource_booking_price_confirmations'))return{rows:[{service_id:'27',slug:'court',name:'Court',pricing_basis:'flat_per_booking',effective_unit_cents:45000,currency:'PHP',
     confirmed_basis:confirmation?.basis??null,confirmed_unit_cents:confirmation?.cents??null,confirmed_currency:confirmation?.currency??null,confirmed_duration_version:confirmation?.version??null}]};
   if(sql.includes('AS unit_cents'))return{rows:[{id:'27',unit_cents:45000,currency:'PHP',pricing_basis:'flat_per_booking'}]};
   if(sql.includes('AS pricing_basis'))return{rows:[priceRow]};
   if(sql.includes('JOIN service_resource_requirements'))return{rows:[{id:'27',name:'Court',slug:'court'}]};
   if(sql.includes('SELECT timezone FROM store_locations'))return{rows:[{timezone:'UTC'}]};
   throw Error(`Unexpected query: ${sql}`);
 }};
 const v4=loadModuleWithMocks(require.resolve('../src/services/bookingSelectionServiceV4'),{
   './queueSelectionCaptureV4':{readCatalog:async()=>raw,capture:async(_client,_scope,selections)=>{captured++;return{catalogRevision:raw.catalogRevision,serviceSelections:selections};}},
   './queueTypeService':{execution:async()=>({type:'resource',capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:true}}}})},
   './entitlementAdmissionService':{admit:async()=>({})},
   './queueResourceMinimumFeasibility':{evaluate:()=>({requestable:true})}
 });
 const request=()=>({selectionContractVersion:4,bookingQuantity:1,executionMode:'parallel',catalogVersion:v4.pricedVersion(raw.catalogRevision,[priceRow]),
   serviceSelections:[{serviceSelectionId:'service',serviceId:'27',resources:[{resourceSelectionId:'court-1',resourceMemberId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',quantity:1,durationCount:1,durationVersion:policyVersion,extras:[]}]}]});
 await withFlags('1','6:7',async()=>{
   const blocked=await v4.catalog(client,scope);
   assert.deepEqual(blocked.resourceServiceSlugs,['court']);
   assert.deepEqual(blocked.services,[]);
   assert.deepEqual(blocked.blockedServices,[{id:'27',name:'Court',reasonCode:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'}]);
   await assert.rejects(v4.quote(client,scope,request()),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   await assert.rejects(v4.slots(client,scope,{...request(),date:'2030-12-01'}),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   assert.equal(captured,0);
   confirmation={basis:'flat_per_booking',cents:45000,currency:'PHP',version:policyVersion};
   assert.deepEqual((await v4.catalog(client,scope)).services.map(item=>item.id),['27']);
   assert.equal((await v4.quote(client,scope,request())).totalCents,45000);
   assert.equal(captured,1);
   confirmation.cents=50000;
   await assert.rejects(v4.quote(client,scope,request()),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   assert.equal(captured,1);
 });
});

test('legacy OTP request rejects an unconfirmed Resource service before insert or delivery',async()=>{
 const events=[];
 const error=Object.assign(new Error('Temporarily unavailable'),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED',statusCode:409});
 const guard={couldApplyToTenant:()=>true,lockScope:async()=>events.push('lock'),assertLegacyAllowed:async()=>{events.push('guard');throw error;}};
 const v4={resolvePublicScope:async()=>scope,assertEnabled:()=>{},sanitizePublicSelections:value=>value,
   quote:async()=>{events.push('quote');throw error;}};
 const otp=loadModuleWithMocks(require.resolve('../src/services/bookingOtpService'),{
   '../config/env':{jwtSecret:'test-only'},
   '../config/db':{withTransaction:async callback=>callback({})},
   './platformMaintenanceService':{assertNewIntake:async()=>{}},
   '../repositories/bookingOtps':{createOtp:async()=>{events.push('insert');throw Error('Unexpected insert');}},
   './notificationService':{sendEmail:async()=>{events.push('delivery');},sendSms:async()=>{events.push('delivery');}}
 });
 const ids=[['../src/services/resourceBookingPriceAdmission',guard],['../src/services/bookingSelectionServiceV4',v4]].map(([path,exports])=>[require.resolve(path),exports]);
 const old=ids.map(([id])=>require.cache[id]);
 const previous=process.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED;
 try{
   process.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED='1';
   ids.forEach(([id,exports])=>{require.cache[id]={id,filename:id,loaded:true,exports};});
   await assert.rejects(otp.requestBookingOtp({tenant:{_id:'6',slug:'vendor',name:'Vendor'},payload:{
     tenantSlug:'vendor',locationSlug:'main',serviceSlug:'court',scheduledStartAt:'2030-12-01T10:00:00.000Z',
     customerName:'Customer',customerEmail:'customer@example.com'}}),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   assert.deepEqual(events,['lock','guard']);
   await assert.rejects(otp.requestBookingOtp({tenant:{_id:'6',slug:'vendor',name:'Vendor'},payload:{
     tenantSlug:'vendor',locationSlug:'main',serviceSlug:'court',scheduledStartAt:'2030-12-01T10:00:00.000Z',
     customerName:'Customer',customerEmail:'customer@example.com',selectionContractVersion:4,
     catalogVersion:'a'.repeat(64),serviceSelections:[]}}),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   assert.deepEqual(events,['lock','guard','lock','quote']);
 }finally{
   ids.forEach(([id],index)=>{if(old[index])require.cache[id]=old[index];else delete require.cache[id];});
   if(previous===undefined)delete process.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED;else process.env.BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED=previous;
 }
});

test('concurrent price invalidation cannot insert or deliver V1 or V4 OTP after branch lock waits',async()=>{
 for(const contractVersion of [1,4]){
   const events=[];
   let releaseLock,signalLock;
   const locked=new Promise(resolve=>{signalLock=resolve;});
   const gate=new Promise(resolve=>{releaseLock=resolve;});
   const error=Object.assign(new Error('Price confirmation changed'),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED',statusCode:409});
   const guard={couldApplyToTenant:()=>true,lockScope:async()=>{events.push('lock');signalLock();await gate;},
     assertLegacyAllowed:async()=>{events.push('recheck');throw error;}};
   const v4={resolvePublicScope:async()=>scope,assertEnabled:()=>{},sanitizePublicSelections:value=>value,
     quote:async()=>{events.push('recheck');throw error;}};
   const otp=loadModuleWithMocks(require.resolve('../src/services/bookingOtpService'),{
     '../config/env':{jwtSecret:'test-only'},
     '../config/db':{withTransaction:async callback=>callback({})},
     './platformMaintenanceService':{assertNewIntake:async()=>{}},
     '../repositories/bookingOtps':{createOtp:async()=>{events.push('insert');}},
     './notificationService':{sendEmail:async()=>events.push('delivery'),sendSms:async()=>events.push('delivery')}
   });
   const ids=[['../src/services/resourceBookingPriceAdmission',guard],['../src/services/bookingSelectionServiceV4',v4]].map(([path,exports])=>[require.resolve(path),exports]);
   const old=ids.map(([id])=>require.cache[id]);
   try{
     ids.forEach(([id,exports])=>{require.cache[id]={id,filename:id,loaded:true,exports};});
     const payload={tenantSlug:'vendor',locationSlug:'main',serviceSlug:'court',scheduledStartAt:'2030-12-01T10:00:00.000Z',
       customerName:'Customer',customerEmail:'customer@example.com',
       ...(contractVersion===4?{selectionContractVersion:4,catalogVersion:'a'.repeat(64),serviceSelections:[]}:{} )};
     const request=otp.requestBookingOtp({tenant:{_id:'6',slug:'vendor',name:'Vendor'},payload});
     await locked;
     assert.deepEqual(events,['lock']);
     releaseLock();
     await assert.rejects(request,{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
     assert.deepEqual(events,['lock','recheck']);
   }finally{ids.forEach(([id],index)=>{if(old[index])require.cache[id]=old[index];else delete require.cache[id];});}
 }
});

test('legacy slot and booking-create entry points reject before availability or booking writes',async()=>{
 const events=[];
 const guard={assertLegacyAllowed:async(_client,_scope,slugs)=>{
   events.push(`guard:${slugs.join(',')}`);
   throw Object.assign(new Error('Temporarily unavailable'),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED',statusCode:409});
 }};
 const booking=loadModuleWithMocks(require.resolve('../src/services/bookingService'),{
   './platformMaintenanceService':{assertNewIntake:async()=>{}},
   './entitlementAdmissionService':{admit:async()=>{}},
   '../config/db':{pool:{query:async()=>{events.push('db-write-or-unexpected-query');throw Error('Unexpected database query');}}},
   '../repositories/tenants':{findTenantBySlug:async()=>({_id:'6',slug:'vendor',publicProfileEnabled:true,vendorApprovalStatus:'approved'})},
   '../repositories/storeLocations':{findLocationByTenantAndSlug:async()=>({_id:'7',isActive:true})},
   '../repositories/vendorServices':{normalizeServiceSlug:value=>value,findServiceByTenantAndSlug:async()=>({_id:'27',slug:'court',isActive:true})},
   '../repositories/locationServices':{findLocationServiceByLocationAndServiceId:async()=>({isActive:true})}
 });
 const id=require.resolve('../src/services/resourceBookingPriceAdmission'),old=require.cache[id];
 try{
   require.cache[id]={id,filename:id,loaded:true,exports:guard};
   await assert.rejects(booking.evaluateComposedBookingSlots({tenantSlug:'vendor',locationSlug:'main',date:'2030-12-01',items:[{serviceSlug:'court',bookingQuantity:1}]}),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   await assert.rejects(booking.createCustomerBooking({user:{_id:'4'},body:{tenantSlug:'vendor',locationSlug:'main',serviceSlug:'court',scheduledStartAt:'2030-12-01T10:00:00.000Z'}}),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
   assert.deepEqual(events,['guard:court','guard:court']);
 }finally{if(old)require.cache[id]=old;else delete require.cache[id];}
});

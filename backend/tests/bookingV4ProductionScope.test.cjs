const {test}=require('node:test');
const assert=require('node:assert/strict');
const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');
const v4=require('../src/services/bookingSelectionServiceV4');

const allowed={tenantId:'6',locationId:'6'};
const other={tenantId:'6',locationId:'7'};
async function withEnvironment(values,run){
 const names=['NODE_ENV','BOOKING_SELECTION_V4_ENABLED','BOOKING_SELECTION_V4_PRODUCTION_SCOPES'];
 const previous=Object.fromEntries(names.map(name=>[name,process.env[name]]));
 try{for(const name of names){if(values[name]===undefined)delete process.env[name];else process.env[name]=values[name];}await run();}
 finally{for(const name of names){if(previous[name]===undefined)delete process.env[name];else process.env[name]=previous[name];}}
}

test('production intake requires the exact numeric tenant and location, and malformed lists fail closed',async()=>{
 await withEnvironment({NODE_ENV:'production',BOOKING_SELECTION_V4_ENABLED:'1',BOOKING_SELECTION_V4_PRODUCTION_SCOPES:'6:6'},async()=>{
   assert.equal(v4.enabledForScope(allowed),true);
   assert.equal(v4.enabledForScope(other),false);
   assert.equal(v4.enabledForScope({tenantId:'5',locationId:'5'}),false);
   assert.doesNotThrow(()=>v4.assertEnabled(allowed));
   assert.throws(()=>v4.assertEnabled(other),{code:'BOOKING_V4_NOT_ENABLED'});
   let queries=0;const client={query:async()=>{queries++;throw Error('unexpected query');}};
   for(const command of [()=>v4.catalog(client,other),()=>v4.slots(client,other,{date:'2030-01-01'}),()=>v4.quote(client,other,{}),()=>v4.capturePlan(client,other,{})])
     await assert.rejects(command(),{code:'BOOKING_V4_NOT_ENABLED'});
   assert.equal(queries,0);
 });
 for(const bad of [undefined,'','*','6:*','6:6,','6:6,6:6','6:6, 5:5','06:6','6:0','x:6','6:6\n','6:6,'.repeat(65),'1:1,'.repeat(65)+'2:2','6:6,'+'1'.repeat(1025)+':1']){
   await withEnvironment({NODE_ENV:'production',BOOKING_SELECTION_V4_ENABLED:'1',BOOKING_SELECTION_V4_PRODUCTION_SCOPES:bad},async()=>{
     assert.equal(v4.enabledForScope(allowed),false);
   });
 }
 await withEnvironment({NODE_ENV:'production',BOOKING_SELECTION_V4_ENABLED:'0',BOOKING_SELECTION_V4_PRODUCTION_SCOPES:'6:6'},async()=>assert.equal(v4.enabledForScope(allowed),false));
});

test('development and test preserve existing global flag behavior',async()=>{
 for(const environment of ['development','test']){
   await withEnvironment({NODE_ENV:environment,BOOKING_SELECTION_V4_ENABLED:'1'},async()=>{
     assert.equal(v4.enabledForScope(allowed),true);assert.equal(v4.enabledForScope(other),true);
   });
   await withEnvironment({NODE_ENV:environment,BOOKING_SELECTION_V4_ENABLED:'0'},async()=>assert.equal(v4.enabledForScope(allowed),false));
 }
});

test('public scope blocks excluded vendors before entitlement while catalog can return disabled',async()=>{
 const admitted=[];
 const replacements=new Map([
   [require.resolve('../src/repositories/tenants'),{findTenantBySlug:async()=>({_id:6,publicProfileEnabled:true,vendorApprovalStatus:'approved'})}],
   [require.resolve('../src/repositories/storeLocations'),{findLocationByTenantAndSlug:async(_id,slug)=>({_id:slug==='main'?6:7,isActive:true})}],
   [require.resolve('../src/services/entitlementAdmissionService'),{admit:async args=>{admitted.push(args);}}]
 ]);
 const saved=new Map([...replacements.keys()].map(id=>[id,require.cache[id]]));
 try{
   for(const [id,exports] of replacements)require.cache[id]={id,filename:id,loaded:true,exports};
   await withEnvironment({NODE_ENV:'production',BOOKING_SELECTION_V4_ENABLED:'1',BOOKING_SELECTION_V4_PRODUCTION_SCOPES:'6:6'},async()=>{
     assert.deepEqual(await v4.resolvePublicScope('berdugo-barber-salon','other',{catalogOnly:true}),other);
     assert.equal(v4.enabledForScope(other),false);
     await assert.rejects(v4.resolvePublicScope('berdugo-barber-salon','other'),{code:'BOOKING_V4_NOT_ENABLED'});
     assert.equal(admitted.length,0);
     assert.deepEqual(await v4.resolvePublicScope('berdugo-barber-salon','main'),allowed);
     assert.equal(admitted.length,1);
   });
 }finally{for(const [id,original] of saved){if(original)require.cache[id]=original;else delete require.cache[id];}}
});

test('allowed Berdugo/Ayala catalog exposes named Signature Skin Fade and four active Barbers',async()=>{
 const members=Array.from({length:4},(_,index)=>({id:`member-${index+1}`,name:`Barber ${index+1}`,isActive:true,archivedAt:null}));
 const service={id:'1',name:'Signature Skin Fade',assignmentPolicy:{mode:'named'},durationPolicy:{baseMinutes:30,minCount:1,maxCount:1,stepCount:1,defaultCount:1,visible:false,revision:'2'},resourceReady:true,quantityMax:1,resourceMembers:members,extras:[]};
 const mocked=loadModuleWithMocks(require.resolve('../src/services/bookingSelectionServiceV4'),{
   './queueSelectionCaptureV4':{readCatalog:async()=>({workflow:{mode:'linear'},catalogRevision:'a'.repeat(64),services:[service]})}
 });
 const client={query:async sql=>{
   if(sql.includes('AS pricing_basis'))return{rows:[{id:'1',name:service.name,slug:'signature-skin-fade',manual_payment_required:false,price_amount_cents:45000,location_price_amount_cents:null,currency:'PHP',pricing_basis:'flat_per_booking',service_updated_at:'2026-12-01',location_updated_at:'2026-12-01'}]};
   if(sql.includes('JOIN service_resource_requirements'))return{rows:[{id:'1',name:service.name,slug:'signature-skin-fade',manual_payment_required:false}]};
   throw Error(`Unexpected query: ${sql}`);
 }};
 await withEnvironment({NODE_ENV:'production',BOOKING_SELECTION_V4_ENABLED:'1',BOOKING_SELECTION_V4_PRODUCTION_SCOPES:'6:6'},async()=>{
   const result=await mocked.catalog(client,allowed);
   assert.equal(result.enabled,true);
   assert.equal(result.services.length,1);
   assert.equal(result.services[0].assignment,'named');
   assert.equal(result.services[0].resourceReady,true);
   assert.deepEqual(result.services[0].resources.map(member=>member.name),members.map(member=>member.name));
   assert.deepEqual(result.resourceServiceSlugs,['signature-skin-fade']);
 });
});

test('ordinary bookings in excluded locations retain the legacy path even when a service has a resource mapping',async()=>{
 let resourceLookups=0;
 const bookingService=loadModuleWithMocks(require.resolve('../src/services/bookingService'),{
   './platformMaintenanceService':{assertNewIntake:async()=>{}},
   '../config/db':{pool:{query:async sql=>{if(sql.includes('FROM service_resource_requirements')){resourceLookups++;return{rows:[{'?column?':1}]};}throw Error(`Unexpected query: ${sql}`);}}},
   '../repositories/tenants':{findTenantBySlug:async()=>({_id:6,publicProfileEnabled:true,vendorApprovalStatus:'approved'})},
   '../repositories/storeLocations':{findLocationByTenantAndSlug:async(_id,slug)=>({_id:slug==='main'?6:7,isActive:true})},
   '../repositories/vendorServices':{normalizeServiceSlug:value=>value,findServiceByTenantAndSlug:async()=>({_id:1,slug:'signature-skin-fade',isActive:true,durationMinutes:30})},
   '../repositories/locationServices':{findLocationServiceByLocationAndServiceId:async()=>({isActive:true})},
   '../repositories/bookings':{}
 });
 const base={tenantSlug:'berdugo-barber-salon',serviceSlug:'signature-skin-fade',scheduledStartAt:'2030-12-01T10:00:00.000Z'};
 await withEnvironment({NODE_ENV:'production',BOOKING_SELECTION_V4_ENABLED:'1',BOOKING_SELECTION_V4_PRODUCTION_SCOPES:'6:6'},async()=>{
   await assert.rejects(bookingService.createCustomerBooking({user:{_id:1,email:'customer@example.test'},body:{...base,locationSlug:'other'}}),
     {message:'Booking verification is required before submitting this request.'});
   assert.equal(resourceLookups,0);
   await assert.rejects(bookingService.createCustomerBooking({user:{_id:1,email:'customer@example.test'},body:{...base,locationSlug:'main'}}),
     {code:'BOOKING_RESOURCE_SELECTION_REQUIRED'});
   assert.equal(resourceLookups,1);
   await assert.rejects(bookingService.createCustomerBooking({user:{_id:1,email:'customer@example.test'},body:{...base,locationSlug:'other',selectionContractVersion:4}}),
     {code:'BOOKING_V4_NOT_ENABLED'});
   assert.equal(resourceLookups,1);
 });
});

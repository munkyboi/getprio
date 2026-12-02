const test=require('node:test');
const assert=require('node:assert/strict');
const v4=require('../src/services/bookingSelectionServiceV4');
const bookings=require('../src/services/bookingService');

const scope={tenantId:'1',locationId:'2'};
const selection=(extras=[])=>({catalogRevision:'a'.repeat(64),serviceSelections:[{
  serviceId:'27',resources:[
    {resourceSelectionId:'court-1',resourceMemberName:'Court 1',quantity:1,durationCount:3,extras},
    {resourceSelectionId:'court-2',resourceMemberName:'Court 2',quantity:1,durationCount:3,extras:[]}
  ]
}]});
const row=(id,unit_cents=45000,pricing_basis='per_selected_resource_duration_unit',currency='PHP')=>({id,unit_cents,pricing_basis,currency});
const client=rows=>({query:async()=>({rows})});

test('priced V4 booking charges each selected court for each duration unit',async()=>{
 const quote=await v4.priceCapturedSelection(client([row('27')]),scope,selection());
 assert.equal(quote.totalCents,270000);
 assert.deepEqual(quote.lines[0].resources.map(item=>item.amountCents),[135000,135000]);
});

test('two services with four distinct named resources quote every selected duration unit',async()=>{
 const captured={catalogRevision:'a'.repeat(64),serviceSelections:['27','28'].map((serviceId,serviceIndex)=>({
  serviceId,resources:[0,1].map(memberIndex=>({
   resourceSelectionId:`resource-${serviceIndex}-${memberIndex}`,
   resourceMemberId:`member-${serviceIndex}-${memberIndex}`,
   resourceMemberName:`Member ${serviceIndex}-${memberIndex}`,
   quantity:1,durationCount:serviceIndex+1,extras:[]
  }))
 }))};
 const quote=await v4.priceCapturedSelection(client([row('27',1000),row('28',2000)]),scope,captured);
 assert.equal(quote.totalCents,10000);
 assert.deepEqual(quote.lines.map(line=>line.amountCents),[2000,8000]);
 assert.deepEqual(quote.lines.map(line=>line.resources.map(resource=>resource.amountCents)),[[1000,1000],[4000,4000]]);
});

test('selection quote prices the requested courts and duration units before slot selection',async()=>{
 const {createHash}=require('node:crypto');
 const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');
 const service={id:'27',resourceReady:true,durationPolicy:{baseMinutes:60,revision:'1'},extras:[]};
 const raw={catalogRevision:'a'.repeat(64),workflow:{mode:'linear'},services:[service]};
 let pricingBasis='per_selected_resource_duration_unit',locationPrice=null;
 const captureModes=[];
 const pricingRow=()=>({id:'27',price_amount_cents:45000,location_price_amount_cents:locationPrice,currency:'PHP',pricing_basis:pricingBasis,service_updated_at:'a',location_updated_at:'a'});
 const mocked=loadModuleWithMocks(require.resolve('../src/services/bookingSelectionServiceV4'),{
  './queueSelectionCaptureV4':{readCatalog:async()=>raw,capture:async(_client,_scope,requested,_revision,options)=>{captureModes.push(options?.bookingExecutionMode);return{catalogRevision:raw.catalogRevision,
   serviceSelections:requested.map(root=>({serviceId:root.serviceId,resources:root.resources.map(resource=>({
    resourceSelectionId:resource.resourceSelectionId,resourceMemberName:resource.resourceMemberId==='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'?'Court 1':'Court 2',
    quantity:resource.quantity,durationCount:resource.durationCount,extras:[]
   }))}))};}},
  './queueTypeService':{execution:async()=>({type:'resource',capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:true}}}})},
  './entitlementAdmissionService':{admit:async()=>({allowed:true})},
  './queueResourceMinimumFeasibility':{evaluate:()=>({requestable:true})}
 });
 const client={query:async sql=>{
  if(sql.includes('AS unit_cents'))return{rows:[row('27',locationPrice??45000,pricingBasis)]};
  if(sql.includes('AS pricing_basis'))return{rows:[pricingRow()]};
  if(sql.includes('JOIN service_resource_requirements'))return{rows:[{id:'27',slug:'court',name:'Court rental'}]};
  throw Error(`Unexpected schedule or database query: ${sql}`);
 }};
 const previous=process.env.BOOKING_SELECTION_V4_ENABLED;process.env.BOOKING_SELECTION_V4_ENABLED='1';
 try{
  const durationVersion=createHash('sha256').update(JSON.stringify([service.id,service.durationPolicy])).digest('hex');
  const body=(counts,executionMode='parallel')=>({selectionContractVersion:4,
   catalogVersion:mocked.pricedVersion(raw.catalogRevision,[pricingRow()]),bookingQuantity:1,executionMode,
   serviceSelections:[{serviceSelectionId:'service',serviceId:'27',resources:counts.map((durationCount,index)=>({
    resourceSelectionId:`court-${index+1}`,resourceMemberId:index===0?'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa':'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    quantity:1,durationCount,durationVersion,extras:[]
   }))}]});
  const scenarios=[
   {counts:[1],totalCents:45000,memberCents:[45000]},
   {counts:[1,1],totalCents:90000,memberCents:[45000,45000]},
   {counts:[3,3],totalCents:270000,memberCents:[135000,135000]},
   {counts:[3,1],totalCents:180000,memberCents:[135000,45000]}
  ];
  for(const executionMode of ['parallel','sequential'])for(const expected of scenarios){
   const request=body(expected.counts,executionMode),quote=await mocked.quote(client,scope,request);
   assert.equal(quote.totalCents,expected.totalCents);
   assert.equal(quote.catalogVersion,request.catalogVersion);
   assert.equal(quote.lines[0].amountCents,expected.totalCents);
   assert.deepEqual(quote.lines[0].resources.map(resource=>resource.amountCents),expected.memberCents);
   assert.deepEqual(quote.lines[0].resources.map(resource=>resource.durationCount),expected.counts);
   assert.deepEqual(quote.lines[0].resources.map(resource=>resource.resourceMemberName),expected.counts.map((_,index)=>`Court ${index+1}`));
   assert.equal(captureModes.at(-1),executionMode);
  }
  const stale=body([1,1]);locationPrice=50000;
  await assert.rejects(mocked.quote(client,scope,stale),{code:'BOOKING_CATALOG_CHANGED'});
  const overridden=await mocked.quote(client,scope,body([1,1]));
  assert.equal(overridden.totalCents,100000);
  assert.deepEqual(overridden.lines[0].resources.map(resource=>resource.amountCents),[50000,50000]);
  const beforeBasisChange=body([3,3]);
  pricingBasis='flat_per_booking';
  await assert.rejects(mocked.quote(client,scope,beforeBasisChange),{code:'BOOKING_CATALOG_CHANGED'});
  const flat=await mocked.quote(client,scope,body([3,3]));
  assert.equal(flat.totalCents,50000);
  assert.equal(flat.lines[0].pricingBasis,'flat_per_booking');
  assert.deepEqual(flat.lines[0].resources.map(resource=>resource.amountCents),[0,0]);
  locationPrice=null;
  assert.equal((await mocked.quote(client,scope,body([3,3]))).totalCents,45000);
 }finally{if(previous===undefined)delete process.env.BOOKING_SELECTION_V4_ENABLED;else process.env.BOOKING_SELECTION_V4_ENABLED=previous;}
});

test('back-to-back capture runs courts in the same service together and pins their intervals',async()=>{
 const {createHash}=require('node:crypto');
 const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');
 const service={id:'27',resourceReady:true,durationPolicy:{baseMinutes:60,revision:'1'},extras:[]};
 const raw={catalogRevision:'a'.repeat(64),workflow:{mode:'linear'},services:[service]};
 const pricingRow={id:'27',price_amount_cents:45000,location_price_amount_cents:null,currency:'PHP',pricing_basis:'per_selected_resource_duration_unit',service_updated_at:'a',location_updated_at:'a'};
 const captured={items:[
  {selectionId:'court-1',selectionKind:'resource',serviceSelectionId:'service',serviceId:'27',durationMinutes:180},
  {selectionId:'court-2',selectionKind:'resource',serviceSelectionId:'service',serviceId:'27',durationMinutes:180}],
  serviceSelections:[{serviceSelectionId:'service',serviceId:'27',serviceName:'Court rental',resources:[]}]};
 const mocked=loadModuleWithMocks(require.resolve('../src/services/bookingSelectionServiceV4'),{
  './queueSelectionCaptureV4':{readCatalog:async()=>raw,capture:async()=>structuredClone(captured)},
  './queueTypeService':{execution:async()=>({type:'resource',capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:true}}}})},
  './entitlementAdmissionService':{admit:async()=>({allowed:true})},
  './queueResourceMinimumFeasibility':{evaluate:()=>({requestable:true})}
 });
 const hours=Array.from({length:7},(_,weekday)=>({weekday,opensAt:'00:00:00',closesAt:'23:59:59',isClosed:false}));
 const client={query:async sql=>{
  if(sql.includes('AS pricing_basis'))return{rows:[pricingRow]};
  if(sql.includes('JOIN service_resource_requirements'))return{rows:[{id:'27',slug:'court',name:'Court rental'}]};
  if(sql.includes('SELECT timezone,is_active'))return{rows:[{timezone:'UTC',is_active:true,observed_at:'2029-11-29T00:00:00.000Z'}]};
  if(sql.includes('FROM store_hours'))return{rows:hours};
  if(sql.includes('vendor_availability_exceptions')||sql.includes('vendor_availability_blocks'))return{rows:[]};
  if(sql.includes('SELECT id::text,manual_payment_required'))return{rows:[{id:'27',manual_payment_required:true}]};
  throw Error(`Unexpected query: ${sql}`);
 }};
 const durationVersion=createHash('sha256').update(JSON.stringify([service.id,service.durationPolicy])).digest('hex');
 const body={selectionContractVersion:4,executionMode:'sequential',scheduledStartAt:'2030-11-30T10:00:00.000Z',bookingQuantity:1,
  catalogVersion:mocked.pricedVersion(raw.catalogRevision,[pricingRow]),serviceSelections:[{serviceSelectionId:'service',serviceId:'27',resources:
   ['court-1','court-2'].map(resourceSelectionId=>({resourceSelectionId,resourceMemberId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',quantity:1,durationCount:3,durationVersion,extras:[]}))}]};
 const previous=process.env.BOOKING_SELECTION_V4_ENABLED;process.env.BOOKING_SELECTION_V4_ENABLED='1';
 try{
  const plan=await mocked.capturePlan(client,scope,body);
  assert.equal(plan.catalogVersion,body.catalogVersion);
  assert.equal(plan.executionMode,'sequential');
  assert.equal(plan.paymentRequired,true);
  assert.ok(plan.captured.items.every(item=>item.bookingScheduleVersion===2));
  assert.equal(plan.scheduledEndAt,'2030-11-30T13:00:00.000Z');
  assert.equal(plan.captured.items[1].scheduledStartAt,'2030-11-30T10:00:00.000Z');
  await assert.rejects(mocked.capturePlan(client,scope,{...body,catalogVersion:raw.catalogRevision}),{code:'BOOKING_CATALOG_CHANGED'});
 }finally{if(previous===undefined)delete process.env.BOOKING_SELECTION_V4_ENABLED;else process.env.BOOKING_SELECTION_V4_ENABLED=previous;}
});

test('location-effective rate is used and opted-out service keeps flat price',async()=>{
 const quote=await v4.priceCapturedSelection(client([row('27',50000,'flat_per_booking')]),scope,selection());
 assert.equal(quote.totalCents,50000);
});

test('configured extras add quantity times duration count at their own service rate',async()=>{
 const extra={extraSelectionId:'balls',serviceId:'28',quantity:2,durationCount:2};
 const quote=await v4.priceCapturedSelection(client([row('27'),row('28',1000)]),scope,selection([extra]));
 assert.equal(quote.totalCents,274000);
 assert.equal(quote.lines[0].resources[0].extras[0].amountCents,4000);
});

test('missing, mixed-currency and oversized quotes fail without an amount',async()=>{
 await assert.rejects(v4.priceCapturedSelection(client([]),scope,selection()),{code:'BOOKING_CATALOG_CHANGED'});
 await assert.rejects(v4.priceCapturedSelection(client([row('27',2147483647)]),scope,selection()),{code:'BOOKING_PRICE_UNAVAILABLE'});
 const extra={extraSelectionId:'balls',serviceId:'28',quantity:1,durationCount:1};
 await assert.rejects(v4.priceCapturedSelection(client([row('27'),row('28',1000,'per_selected_resource_duration_unit','USD')]),scope,selection([extra])),{code:'BOOKING_PRICE_UNAVAILABLE'});
 await assert.rejects(v4.priceCapturedSelection(client([row('27'),row('28',1000,'flat_per_booking')]),scope,selection([extra])),{code:'BOOKING_EXTRA_PRICE_UNSUPPORTED'});
});

test('catalog revision changes when a location overrides the price',()=>{
 const first={id:'27',price_amount_cents:45000,location_price_amount_cents:null,currency:'PHP',pricing_basis:'per_selected_resource_duration_unit',service_updated_at:'a',location_updated_at:'a'};
 const second={...first,location_price_amount_cents:50000,location_updated_at:'b'};
 assert.notEqual(v4.pricedVersion('a'.repeat(64),[first]),v4.pricedVersion('a'.repeat(64),[second]));
 assert.equal(v4.commandHash('quote',{a:1,b:2}),v4.commandHash('quote',{b:2,a:1}));
});

test('parallel booking detail uses pinned intervals and quote breakdown',()=>{
 const snapshot={scheduledStartAt:'2026-11-30T10:00:00.000Z',scheduledEndAt:'2026-11-30T13:00:00.000Z',
  priceQuote:{totalCents:270000,currency:'PHP'},captured:{serviceSelections:[{serviceName:'Court rental',resources:[
   {resourceMemberName:'Court 1',quantity:1,durationCount:3,durationMinutes:180,extras:[{serviceName:'Balls',quantity:1,durationCount:1,durationMinutes:60}]},
   {resourceMemberName:'Court 2',quantity:1,durationCount:3,durationMinutes:180,extras:[]}
  ]}]}};
 const detail=v4.display(snapshot);
 assert.equal(detail.services[0].resources[0].scheduledEndAt,'2026-11-30T13:00:00.000Z');
 assert.equal(detail.services[0].resources[0].extras[0].scheduledEndAt,'2026-11-30T11:00:00.000Z');
 assert.equal(detail.priceQuote.totalCents,270000);
});

test('back-to-back booking detail keeps each member interval and priced quote',()=>{
 const snapshot={executionMode:'sequential',scheduledStartAt:'2026-11-30T10:00:00.000Z',scheduledEndAt:'2026-11-30T13:00:00.000Z',
  priceQuote:{totalCents:270000,currency:'PHP'},captured:{items:[
   {selectionId:'court-1',scheduledStartAt:'2026-11-30T10:00:00.000Z',scheduledEndAt:'2026-11-30T13:00:00.000Z'},
   {selectionId:'court-2',scheduledStartAt:'2026-11-30T10:00:00.000Z',scheduledEndAt:'2026-11-30T13:00:00.000Z'}],
   serviceSelections:[{serviceName:'Court rental',resources:[
    {resourceSelectionId:'court-1',resourceMemberName:'Court 1',quantity:1,durationCount:3,durationMinutes:180,extras:[]},
    {resourceSelectionId:'court-2',resourceMemberName:'Court 2',quantity:1,durationCount:3,durationMinutes:180,extras:[]}]}]}};
 const detail=v4.display(snapshot);
 assert.equal(detail.executionMode,'sequential');
 assert.equal(detail.services[0].resources[1].scheduledStartAt,'2026-11-30T10:00:00.000Z');
 assert.equal(detail.services[0].resources[1].scheduledEndAt,'2026-11-30T13:00:00.000Z');
 assert.equal(detail.priceQuote.totalCents,270000);
});

test('booking snapshot persists the quoted total, not the legacy flat amount',()=>{
 const items=[{serviceId:'27',priceAmountCents:45000}];
 const quote={totalCents:270000,lines:[{serviceId:'27',amountCents:270000}]};
 assert.equal(bookings.applyQuotedBundlePrices(items,quote)[0].priceAmountCents,270000);
 assert.equal(items[0].priceAmountCents,45000);
 assert.deepEqual(bookings.applyQuotedBundlePrices(items,null),items);
 assert.throws(()=>bookings.applyQuotedBundlePrices(items,{totalCents:270000,lines:[]}),{code:'BOOKING_PRICE_UNAVAILABLE'});
});

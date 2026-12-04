const test=require('node:test'),assert=require('node:assert/strict');
const nonBookingClient={query:async(sql)=>{assert.match(sql,/p.source='booking'/);return{rows:[]};}};
const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');
test('only selected named members affect waiting-request candidacy',async()=>{
 const service={serviceSelectionId:'service',serviceId:'1',resources:[{resourceSelectionId:'selection',resourceMemberId:'court4',quantity:1,durationCount:1,durationPolicyRevision:'1',extras:[]}]};
 const states={court3:'unavailable',court4:'available'};
 const projection=loadModuleWithMocks(require.resolve('../src/services/queueResourceConflictProjection'),{
 './queueSelectionCaptureV4':{readCatalog:async()=>({catalogRevision:'catalog',services:[]})},
 './queueNamedAvailabilityService':{evaluate:async()=>({checkedAt:new Date(),selections:[{selectionId:'selection',availability:{state:'available'},resourceMembers:Object.entries(states).map(([id,state])=>({id,availability:{state,reasonCode:'RESOURCE_OCCUPIED'}}))}]})}
 });
 assert.equal(await projection.readWaitingConflict(nonBookingClient, {}, {id:'draft',revision:'1'},[service]),null,'Court3 occupancy must not block a Court4 request');
 service.resources[0].resourceMemberId='court3';
 assert.equal((await projection.readWaitingConflict(nonBookingClient, {}, {id:'draft',revision:'1'},[service])).code,'RESOURCE_OCCUPIED');
});

test('legacy roots or extras without V4 policies preserve recorded conflicts; V4 still checks missing services',async()=>{
 const wait={code:'RESOURCE_CAPACITY_UNAVAILABLE',selectionId:'trainer',message:'Busy trainer'};
 const resource={resourceSelectionId:'court',resourceMemberId:'court1',quantity:1,durationMinutes:60,extras:[]};
 let services=[],evaluations=0;
 const projection=loadModuleWithMocks(require.resolve('../src/services/queueResourceConflictProjection'),{
  './queueSelectionCaptureV4':{readCatalog:async()=>({catalogRevision:'catalog',services})},
  './queueNamedAvailabilityService':{evaluate:async()=>{evaluations++;return {checkedAt:new Date(),selections:[{selectionId:'court',availability:{state:'unknown',reasonCode:'SERVICE_NOT_CONFIGURED',message:'Review current configuration'},resourceMembers:[]}]};}}
 });
 const input=[{serviceSelectionId:'rental',serviceId:'1',resources:[resource]}];
 assert.deepEqual(await projection.readWaitingConflict(nonBookingClient, {}, {},input,{contractVersion:3,resourceWait:wait}),wait);
 services=[{id:'1'}];resource.extras=[{extraSelectionId:'trainer',serviceId:'2',quantity:1,durationMinutes:60}];
 assert.deepEqual(await projection.readWaitingConflict(nonBookingClient, {}, {},input,{contractVersion:3,resourceWait:wait}),wait);
 assert.equal(evaluations,0,'unsupported legacy policies must not invent member conflicts');
 assert.equal((await projection.readWaitingConflict(nonBookingClient, {}, {},input,{contractVersion:4,resourceWait:wait})).code,'SERVICE_NOT_CONFIGURED');
 assert.equal(evaluations,1,'V4 configuration conflicts must remain visible');
 services.push({id:'2'});
 assert.equal((await projection.readWaitingConflict(nonBookingClient, {}, {},input,{contractVersion:3,resourceWait:wait})).code,'SERVICE_NOT_CONFIGURED');
 assert.equal(evaluations,2,'fully represented legacy selections still use live checks');
});

test('linked booking conflict projection honors saved execution mode for hours and staggered pool demand',async()=>{
 const future=require('../src/services/bookingScheduledCapacityV4');
 const item=(selectionId,durationMinutes,resourceMemberId)=>({selectionId,selectionKind:'resource',serviceSelectionId:'root',serviceId:'service',durationMinutes,resourceMemberId,resource:{poolId:'9',totalUnits:1}});
 const items=[item('court-one',60,'member-one'),item('court-two',30,'member-two')];
 const serviceSelections=[{serviceSelectionId:'root',serviceId:'service',resources:items.map((resource,index)=>({resourceSelectionId:resource.selectionId,resourceMemberId:resource.resourceMemberId,quantity:1,durationCount:index?1:2,durationPolicyRevision:'revision',extras:[]}))}];
 async function evaluate(executionMode){
  const scheduleCalls=[],demandCalls=[];
  const projection=loadModuleWithMocks(require.resolve('../src/services/queueResourceConflictProjection'),{
   './queueSelectionCaptureV4.js':{readCatalog:async()=>({catalogRevision:'catalog',services:[]})},
   './queueNamedAvailabilityService.js':{evaluate:async()=>({checkedAt:new Date(),selections:[]})},
   './bookingSelectionServiceV4.js':{current:async()=>({revision:'3',snapshot:{executionMode,scheduledStartAt:'2026-11-02T09:00:00Z',captured:{items}}}),assertFrozenResources:async()=>{},assertSchedule:async(_client,_scope,_items,_start,options)=>scheduleCalls.push(options.executionMode)},
   '../repositories/bookings.js':{findBookingById:async()=>({_id:'booking',queueTicketId:'ticket',scheduledStartAt:'2026-11-02T09:00:00Z',checkedInAt:'2026-11-02T08:55:00Z'})},
   './bookingScheduledCapacityV4.js':{...future,readFuturePromises:async()=>[],assertIntervalCapacity:(demands,existing,capacity)=>{demandCalls.push(demands);return future.assertIntervalCapacity(demands,existing,capacity);}},
  });
  const client={query:async(sql)=>{
   if(sql.includes('JOIN ticket_service_plans'))return{rows:[{id:'booking'}]};
   if(sql.includes('clock_timestamp() AS at'))return{rows:[{at:'2026-11-02T10:00:00Z'}]};
   if(sql.includes('SELECT capacity FROM location_resource_pools'))return{rows:[{capacity:1}]};
   return{rows:[]};
  }};
  const result=await projection.readWaitingConflict(client,{tenantId:'1',locationId:'2'},{id:'draft',revision:'3',published_ticket_id:'ticket'},serviceSelections,{contractVersion:4});
  return{result,scheduleCalls,demandCalls};
 }
 const sequential=await evaluate('sequential');
 assert.equal(sequential.result,null);
 assert.deepEqual(sequential.scheduleCalls,['sequential','sequential']);
 assert.deepEqual(sequential.demandCalls[0].map(item=>[item.starts_at.toISOString(),item.ends_at.toISOString()]),[
  ['2026-11-02T10:00:00.000Z','2026-11-02T11:00:00.000Z'],
  ['2026-11-02T11:00:00.000Z','2026-11-02T11:30:00.000Z'],
 ]);
 const parallel=await evaluate('parallel');
 assert.equal(parallel.result.code,'BOOKING_RESOURCE_CONFLICT');
 assert.deepEqual(parallel.demandCalls[0].map(item=>item.starts_at.toISOString()),['2026-11-02T10:00:00.000Z','2026-11-02T10:00:00.000Z']);
});

test('early linked booking projection requires arrival and preserves shifted resource conflicts',async()=>{
 let scheduled='2026-11-02T12:00:00Z';const observed='2026-11-02T11:50:00Z';
 const item={selectionId:'selection',selectionKind:'resource',serviceSelectionId:'service',serviceId:'service',durationMinutes:30,resourceMemberId:'member-one',resource:{poolId:'9',totalUnits:1}};
 const booking={_id:'booking',queueTicketId:'ticket',scheduledStartAt:scheduled,checkedInAt:'2026-11-02T11:49:00Z'};
 let promises=[];
 const projection=loadModuleWithMocks(require.resolve('../src/services/queueResourceConflictProjection'),{
  './bookingSelectionServiceV4.js':{current:async()=>({revision:'3',snapshot:{executionMode:'parallel',scheduledStartAt:scheduled,captured:{items:[item]}}}),assertFrozenResources:async()=>{},assertSchedule:async()=>{}},
  '../repositories/bookings.js':{findBookingById:async()=>booking},
  './bookingScheduledCapacityV4.js':{...require('../src/services/bookingScheduledCapacityV4'),readFuturePromises:async()=>promises},
 });
 const client={query:async sql=>{
  if(sql.includes('JOIN ticket_service_plans'))return{rows:[{id:'booking'}]};
  if(sql.includes('clock_timestamp() AS at'))return{rows:[{at:observed}]};
  if(sql.includes('SELECT capacity FROM location_resource_pools'))return{rows:[{capacity:1}]};
  return{rows:[]};
 }};
 const read=()=>projection.readWaitingConflict(client,{tenantId:'1',locationId:'2'},{id:'draft',revision:'3',published_ticket_id:'ticket'},[{serviceSelectionId:'service',serviceId:'service',resources:[]}],{contractVersion:4});
 assert.equal(await read(),null);
 booking.checkedInAt=null;assert.equal((await read()).code,'BOOKING_NOT_STARTED');
 booking.checkedInAt='2026-11-02T11:49:00Z';scheduled='2026-11-02T12:20:00Z';booking.scheduledStartAt=scheduled;
 assert.equal((await read()).code,'BOOKING_NOT_STARTED');
 scheduled='2026-11-02T12:00:00Z';assert.equal((await read()).code,'BOOKING_RESERVATION_INCONSISTENT');
 booking.scheduledStartAt=scheduled;
 promises=[{units:1,resource_member_id:'member-one',starts_at:new Date('2026-11-02T11:45:00Z'),ends_at:new Date('2026-11-02T12:05:00Z')}];
 assert.equal((await read()).code,'BOOKING_RESOURCE_CONFLICT');
});

test('only confirmed or rescheduled linked bookings permit a disabled offering in projection',async()=>{
 let status='confirmed';const options=[];
 const item={selectionId:'selection',selectionKind:'resource',serviceSelectionId:'service',serviceId:'service',durationMinutes:30,resource:{poolId:'9',totalUnits:1}};
 const projection=loadModuleWithMocks(require.resolve('../src/services/queueResourceConflictProjection'),{
  './bookingSelectionServiceV4':{current:async()=>({revision:'1',snapshot:{scheduledStartAt:'2026-11-02T12:00:00Z',captured:{items:[item]}}}),assertFrozenResources:async(_c,_b,_s,option)=>options.push(option.allowInactiveLocationService),assertSchedule:async()=>{}},
  '../repositories/bookings':{findBookingById:async()=>({_id:'1',status,queueTicketId:'2',scheduledStartAt:'2026-11-02T12:00:00Z',checkedInAt:'2026-11-02T11:50:00Z'})},
  './bookingScheduledCapacityV4':{...require('../src/services/bookingScheduledCapacityV4'),readFuturePromises:async()=>[]},
 });
 const client={query:async sql=>sql.includes('JOIN ticket_service_plans')?{rows:[{id:'1'}]}:sql.includes('clock_timestamp() AS at')?{rows:[{at:'2026-11-02T11:55:00Z'}]}:sql.includes('SELECT capacity FROM location_resource_pools')?{rows:[{capacity:1}]}:{rows:[]}};
 for(status of ['confirmed','rescheduled','pending','canceled']) await projection.readWaitingConflict(client,{tenantId:'1',locationId:'2'},{published_ticket_id:'2'},[{serviceSelectionId:'service',serviceId:'service',resources:[]}]);
 assert.deepEqual(options,[true,true,false,false]);
});

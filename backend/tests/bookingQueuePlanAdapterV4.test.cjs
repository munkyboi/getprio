const {test}=require('node:test');
const assert=require('node:assert/strict');
const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');

test('booking check-in preserves sequential execution mode in the live queue plan',async()=>{
 const target=require.resolve('../src/services/bookingQueuePlanAdapterV4');
 const calls=[];let capturedMode=null;
 const snapshot={
  executionMode:'sequential',scheduledStartAt:'2026-11-02T10:00:00.000Z',catalogVersion:'a'.repeat(64),
  internalSelections:[],
  captured:{workflow:{configurationRevision:'workflow-rev'},items:[{selectionId:'resource-1',serviceSelectionId:'service-1',bookingScheduleVersion:2},{selectionId:'resource-2',serviceSelectionId:'service-1',bookingScheduleVersion:2}],serviceSelections:[{serviceSelectionId:'service-1'}]},
 };
 const adapter=loadModuleWithMocks(target,{
  './bookingSelectionServiceV4':{
   assertCurrentProtection:async()=>({snapshot,revision:'3'}),
   assertSchedule:async(_client,_scope,_items,_start,options)=>{capturedMode=options.executionMode;},
  },
  './queueWorkflowService':{readVersion:async()=>({mode:'linear',configurationRevision:'workflow-rev'})},
  '../repositories/queueSelectionRepository':{captureChildren:async()=>{}},
 });
 const client={query:async(sql,values)=>{calls.push({sql,values});return{rows:[]};}};
 await adapter.captureLinkedPlan(client,{
  tenant:{_id:'7'},location:{_id:'8'},ticket:{_id:'9'},booking:{_id:'10',customerName:'Customer',customerEmail:'',customerPhone:'',notes:''},actorUserId:'11',actorRole:'customer',
 });
 assert.equal(capturedMode,'sequential');
 const plan=calls.find(call=>call.sql.includes('INSERT INTO ticket_service_plans'));
 assert.match(plan.sql,/execution_mode/);
 assert.equal(plan.values[4],'sequential');
 assert.deepEqual(JSON.parse(plan.values[5]).map(item=>item.bookingScheduleVersion),[2,2]);
});

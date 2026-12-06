const test=require('node:test'),assert=require('node:assert/strict');
const {loadModuleWithMocks}=require('./helpers/loadModuleWithMocks.cjs');
const projection=loadModuleWithMocks(require.resolve('../src/repositories/queueSelectionProjection'),{
 '../services/queueServiceHoursEligibilityService':{read:async()=>({status:'not_enforced'})}
});
async function read(source,items){
 const row={id:'ticket',status:'called',contract_version:4,execution_mode:'sequential',source,items,service_selections:[],stage_attempt_id:'attempt',revision:'1',workflow_mode:'linear',observed_at:new Date()};let queries=0;
 const client={async query(sql){queries++;if(sql.includes('FROM tickets t JOIN')){assert.match(sql,/p\.source/);return {rows:[row]};}if(sql.includes('FROM queue_stage_attempts'))return {rows:[{id:'attempt',stage_id:'stage',state:'in_service'}]};return {rows:[]};}};
 const result=await projection.read(client,{tenantId:'1',locationId:'1'},{id:'draft',customer:{},notes:''});assert.ok(queries>=7);return result;
}
test('queue projection exposes actual backend sequential grouping, including legacy and malformed snapshots',async()=>{
 const v2=[{bookingScheduleVersion:2,selectionKind:'resource',serviceSelectionId:'a'}];
 for(const [source,items,expected] of [['booking',v2,'service'],['booking',[{selectionKind:'resource'}],'resource'],['staff_selection',v2,'resource'],['booking',[{bookingScheduleVersion:9}],null],[null,v2,null]]){
  assert.equal((await read(source,items)).sequentialGrouping,expected);
 }
});

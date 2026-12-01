const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const core=require('../src/services/queueServiceHoursService');
function load(name,mocks){const file=path.join(__dirname,'../src/services',name),module={exports:{}};vm.runInNewContext(fs.readFileSync(file,'utf8'),{module,exports:module.exports,require:id=>Object.hasOwn(mocks,id)?mocks[id]:require(require.resolve(id,{paths:[path.dirname(file)]})),console,Buffer,Date},{filename:file});return module.exports;}
const scope={tenantId:'1',locationId:'10',actorUserId:'2'},context={tenant:{_id:'1',slug:'courts'},location:{_id:'10'},actorUserId:'2'};
function captured(){return {contractVersion:4,workflow:{mode:'linear',configurationRevision:'1',stages:[],stations:[]},requiredStages:[{stageId:null,serviceSelectionIds:['s']}],serviceSelections:[{serviceSelectionId:'s',serviceId:'1',resources:[]}],items:[{selectionId:'r',selectionKind:'resource',serviceSelectionId:'s',serviceId:'1',resourceMemberId:null,quantity:20,durationMinutes:30,resource:{poolId:'100',totalUnits:20}}]};}
function fixture({mode='parallel',queueType='resource',twoResources=false}={}){
 const state={now:'2026-10-20T08:30:00.000Z',clockReads:0,creates:0,queries:[],receipt:null,commits:0,rollbacks:0,admissions:0,hoursMode:null};
 const client={query:async(sql,args)=>{state.queries.push({sql,args});if(sql.includes('SELECT payload_hash,result'))return {rows:state.receipt?[state.receipt]:[]};if(sql.includes('SELECT l.is_active'))return {rows:[{is_active:true,tenant_active:true,timezone:'Asia/Manila'}]};if(sql.includes("UPDATE queue_plan_drafts SET state='published'"))return {rows:[{id:'plan',revision:'2',published_ticket_id:'ticket'}]};if(sql.includes('INSERT INTO queue_plan_command_receipts'))state.receipt={payload_hash:args[4],result:JSON.parse(args[5])};return {rows:[]};}};
 const serviceHours={...core,assertPlanFits:async(_client,_scope,items,workflow,executionMode)=>{assert.equal(_client,client);state.clockReads++;state.hoursMode=executionMode;return core.assertFits(core.windowAt({now:state.now,timezone:'Asia/Manila',hours:[{weekday:2,opensAt:'09:00',closesAt:'17:00',isClosed:false}]}),core.durationMinutes(items,workflow,executionMode));}};
 const mocks={'./queueTypeService':{execution:async()=>({type:queueType,capabilities:{resource:true,workflow:true}}),assertAdmission:async()=>{}},'./queueServiceHoursService':serviceHours,'../config/db':{pool:{}},'../repositories/queuePlanDrafts':{find:async()=>({id:'plan',state:'draft',revision:'1',customer:{name:'Hours QA'},catalog_revision:'catalog',service_selections:[],selection_contract_version:4,execution_mode:mode}),validateDraft:()=>{},dto:()=>({id:'plan'})},'../repositories/queuePlanProjection':{read:async()=>({id:'plan'})},'./queueWorkflowService':{read:async()=>captured().workflow,readVersion:async()=>captured().workflow},'./queueSelectionCaptureV4':{capture:async()=>{const result=captured();if(twoResources)result.items.push({...result.items[0],selectionId:'r2'});return result;}},'./queuePlanCatalog':{},'./queueService':{assertQueueIntakeOpen:async()=>({businessDate:'2026-10-20'}),assertWaitingIntakeCapacityAvailable:async()=>{},createTicketForTenantInTransaction:async()=>{state.creates++;return {_id:'ticket'};},recordCreatedTicketEvent:async()=>{}},'./queueHelpers':{},'./vendorQueueTransactionService':{withVendorQueueTransaction:async(_context,operation)=>{try{const result=await operation(client,{}, {tenantMemberships:[{role:'owner'}]});state.commits++;return result;}catch(error){state.rollbacks++;throw error;}}},'./platformMaintenanceService':{assertNewIntake:async()=>{}},'./entitlementAdmissionService':{admit:async()=>{state.admissions++;}},'./storeHoursService':{assertLocationOpenForCustomerJoin:async()=>{}},'./contentModeration':{assertPublicTextFieldsAllowed:()=>{}},'./queueEvents':{publish:()=>{}}};
 return {state,client,service:load('queuePlanPublishService.js',mocks),command:{draftId:'plan',operationKey:'key',body:{expectedPlanRevision:'1',expectedCatalogRevision:'catalog'}}};
}
test('V4 exact-close publish tags every duration snapshot; exact committed receipt replay bypasses later hours',async()=>{
 const f=fixture();await f.service.publish(context,f.command);assert.equal(f.state.creates,1);assert.equal(f.state.clockReads,1);
 const plan=f.state.queries.find(q=>q.sql.includes('INSERT INTO ticket_service_plans'));const version=f.state.queries.find(q=>q.sql.includes('INSERT INTO queue_plan_versions'));const definition=f.state.queries.find(q=>q.sql.includes('INSERT INTO queue_selection_definitions')&&q.args[3]==='resource');
 for(const snapshot of [JSON.parse(plan.args[3])[0],JSON.parse(version.args[7])[0],JSON.parse(definition.args[15])])assert.equal(snapshot.storeHoursEnforcementVersion,1);
 f.state.now='2026-10-20T09:01:00Z';await f.service.publish(context,f.command);assert.equal(f.state.clockReads,1);assert.equal(f.state.creates,1);
 f.state.receipt=null;await assert.rejects(f.service.publish(context,{...f.command,draftId:'fresh-draft',operationKey:'fresh-key'}),{code:'SERVICE_DURATION_EXCEEDS_STORE_HOURS'});assert.equal(f.state.creates,1);assert.equal(f.state.admissions,1);assert.equal(f.state.rollbacks,1);
});
test('too-long V4 publication rejects before allowance or ticket/stage/definition writes',async()=>{
 const f=fixture();f.state.now='2026-10-20T08:30:00.001Z';await assert.rejects(f.service.publish(context,f.command),{code:'SERVICE_DURATION_EXCEEDS_STORE_HOURS'});assert.equal(f.state.creates,0);assert.equal(f.state.admissions,0);assert.equal(f.state.queries.filter(q=>/^\s*(UPDATE|INSERT|DELETE)/u.test(q.sql)).length,0);
});
test('V4 publication persists selected mode and uses its total before ticket creation',async()=>{
 const parallel=fixture({mode:'parallel',twoResources:true});await parallel.service.publish(context,parallel.command);
 const parallelPlan=parallel.state.queries.find(q=>q.sql.includes('INSERT INTO ticket_service_plans'));
 assert.equal(parallel.state.hoursMode,'parallel');assert.equal(parallelPlan.args[13],'parallel');
 const sequential=fixture({mode:'sequential',twoResources:true});
 await assert.rejects(sequential.service.publish(context,sequential.command),{code:'SERVICE_DURATION_EXCEEDS_STORE_HOURS'});
 assert.equal(sequential.state.hoursMode,'sequential');assert.equal(sequential.state.creates,0);
 sequential.state.now='2026-10-20T08:00:00.000Z';await sequential.service.publish(context,sequential.command);
 const sequentialPlan=sequential.state.queries.find(q=>q.sql.includes('INSERT INTO ticket_service_plans'));
 assert.equal(sequentialPlan.args[13],'sequential');
 const unsupported=fixture({mode:'sequential',queueType:'workflow'});
 await assert.rejects(unsupported.service.publish(context,unsupported.command),{code:'QUEUE_TYPE_ADMISSION_REQUIRED'});
 assert.equal(unsupported.state.creates,0);
});
test('hours metadata reads DB clock and current timezone/hours through the same locked transaction client',async()=>{
 const client={query:async(sql,args)=>{assert.match(sql,/clock_timestamp\(\)/);assert.equal(args.join(','),'1,10');return {rows:[{timezone:'Asia/Manila',observed_at:new Date('2026-10-20T08:30:00.001Z')}]};}};
 let reads=0;const service=load('queueServiceHoursService.js',{'../repositories/storeLocations':{listHoursByLocationId:async(id,options)=>{assert.equal(id,'10');assert.equal(options.client,client);reads++;return [{weekday:2,opensAt:'09:00',closesAt:reads===1?'17:00':'18:00',isClosed:false}];}}});
 const first=await service.readWindow(client,scope),second=await service.readWindow(client,scope);assert.equal(first.remainingWholeMinutes,29);assert.equal(second.remainingWholeMinutes,89);assert.equal(first.observedAt,'2026-10-20T08:30:00.001Z');
});
function amendment({tagged=true,closed=false,mixed=false,executionMode='parallel'}={}){
 const queries=[];let checks=0,checkedMode=null;const original=captured().items.map(item=>({...item,stageId:'stage',...(tagged?{storeHoursEnforcementVersion:1}:{})}));if(mixed)original.push({...original[0],selectionId:'other',storeHoursEnforcementVersion:2});
 const p={contract_version:4,items:original,execution_mode:executionMode,workflow_configuration_revision:'1',workflow_mode:'linear',revision:'1',stage_id:'stage'};
 const client={query:async(sql,args)=>{queries.push({sql,args});return {rows:sql.includes('COALESCE(max')?[{n:'0'}]:[]};}};
 const helper={...core,assertPlanFits:async(_client,_scope,items,workflow,mode)=>{checks++;checkedMode=mode;core.assertFits(core.windowAt({now:closed?'2026-10-20T08:31:00Z':'2026-10-20T08:30:00Z',timezone:'Asia/Manila',hours:[{weekday:2,opensAt:'09:00',closesAt:'17:00',isClosed:false}]}),core.durationMinutes(items,workflow,mode));}};
 const service=load('queueSelectionCommandService.js',{'./queueTypeService':{assertAmendment:async()=>{}},'./queueServiceHoursService':helper,'./queueWorkflowService':{readVersion:async()=>captured().workflow},'./queueSelectionCaptureV4':{capture:async()=>captured()}});
 return {queries,checks:()=>checks,checkedMode:()=>checkedMode,run:()=>service.execute(client,{}, {scope,tenant:context.tenant,location:context.location,ticket:{_id:'ticket',status:'waiting'},p,stage:{id:'attempt',stage_id:'stage'},action:'amend',body:{contractVersion:4,reason:'Hours QA',serviceSelections:[],expectedCatalogRevision:'catalog'},draft:{id:'plan'}})};
}
test('V4 amendment checks closing hours against the locked published mode',async()=>{
 const f=amendment({executionMode:'sequential'});await f.run();
 assert.equal(f.checkedMode(),'sequential');
});
test('tagged amendment preserves marker in all replacement snapshots; historical amendments stay untagged',async()=>{
 for(const tagged of [true,false]){
  const f=amendment({tagged});await f.run();assert.equal(f.checks(),tagged?1:0);
  const plan=f.queries.find(q=>q.sql.includes('UPDATE ticket_service_plans SET items'));const version=f.queries.find(q=>q.sql.includes('INSERT INTO queue_plan_versions'));const definition=f.queries.find(q=>q.sql.includes('INSERT INTO queue_selection_definitions')&&q.args[3]==='resource');
  for(const snapshot of [JSON.parse(plan.args[3])[0],JSON.parse(version.args[8])[0],JSON.parse(definition.args[15])])assert.equal(snapshot.storeHoursEnforcementVersion,tagged?1:undefined);
 }
});
test('blocked or malformed-provenance amendments cancel no protection, supersede no attempt and write no snapshot',async()=>{
 for(const options of [{closed:true},{mixed:true}]){
  const f=amendment(options);await assert.rejects(f.run(),{code:options.closed?'SERVICE_DURATION_EXCEEDS_STORE_HOURS':'STORE_HOURS_UNAVAILABLE'});assert.ok(f.queries.every(q=>!/^\s*(UPDATE|INSERT|DELETE)/u.test(q.sql)));
 }
});
function commandFixture(action,{tagged=true,replay=false}={}){
 let hoursChecks=0,executed=0;const queries=[];const items=captured().items.map(item=>({...item,stageId:'stage',...(tagged?{storeHoursEnforcementVersion:1}:{})}));
 const body={expectedTicketRevision:'1',expectedPlanRevision:'1',currentStageId:'stage',expectedStageRevision:'1',...(action==='retry'?{childAttemptId:'11111111-1111-4111-8111-111111111111',expectedChildRevision:'1'}:{}),...(action==='complete'?{allocationGroupId:'11111111-1111-4111-8111-111111111111',completeAll:true}:{}),...(action==='interrupt'?{allocationGroupId:'11111111-1111-4111-8111-111111111111',reason:'Hours QA'}:{})};
 const plan={ticket_id:'ticket',contract_version:4,items,revision:'1',ticket_revision:'1',workflow_mode:'linear',stage_attempt_id:'attempt',stage_id:'stage'};
 const client={query:async(sql,args)=>{queries.push(sql);if(sql.includes('SELECT l.is_active,t.is_active'))return {rows:[{is_active:true,tenant_active:true}]};if(sql.includes('SELECT payload_hash,result')){const canonical=v=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;const hash=require('node:crypto').createHash('sha256').update(JSON.stringify(canonical({action,draftId:'plan',body}))).digest('hex');return {rows:replay?[{payload_hash:hash,result:{plan:{id:'already-committed'}}}]:[]};}if(sql.includes('SELECT *,revision::text,ticket_revision::text'))return {rows:[plan]};if(sql.includes('SELECT *,revision::text FROM queue_stage_attempts'))return {rows:[{id:'attempt',stage_id:'stage',revision:'1'}]};return {rows:[]};}};
 const helper={...core,assertRemainingPlanFits:async(_client,_scope,p,_stage,options)=>{if(core.provenance(p.items)==='historical')return;hoursChecks++;if(action==='retry')assert.equal(options.retryChildId,body.childAttemptId);throw Object.assign(new Error('Too late'),{code:'SERVICE_DURATION_EXCEEDS_STORE_HOURS',statusCode:409});}};
 const mocks={'./queueTypeService':{assertAmendment:async()=>{}},'./queueServiceHoursService':helper,'../config/db':{pool:{}},'./vendorQueueTransactionService':{withVendorQueueTransaction:async(_scope,fn)=>fn(client,{}, {tenantMemberships:[{role:'owner'}]})},'../repositories/queuePlanDrafts':{find:async()=>({id:'plan',state:'published',published_ticket_id:'ticket'})},'../repositories/queueGroupedLedger':{expireUnstarted:async()=>false},'../repositories/tickets':{findTicketByIdForUpdate:async()=>({_id:'ticket',tenantId:'1',locationId:'10',status:'waiting'})},'../repositories/queuePlanProjection':{read:async()=>({id:'plan',planRevision:'1'})},'./queueSelectionCommandService':{execute:async()=>executed++},'./queueEvents':{publish:()=>{}},'./queueCounterBinding':{validate:()=>{}},'./queueService':{assertQueueDayOpen:async()=>({businessDate:'2026-10-20'})}};
 return {run:()=>load('queuePlanCommandService.js',mocks).execute(context,{draftId:'plan',action,operationKey:'hours-command',body}),hoursChecks:()=>hoursChecks,executed:()=>executed,queries};
}
test('new tagged Call/Start/Retry enforce before command writes; historical Start/Retry and active outcomes retain behavior',async()=>{
 for(const action of ['call','start','retry']){const f=commandFixture(action);await assert.rejects(f.run(),{code:'SERVICE_DURATION_EXCEEDS_STORE_HOURS'});assert.equal(f.hoursChecks(),1);assert.equal(f.executed(),0);assert.ok(f.queries.every(sql=>!/^\s*(UPDATE|INSERT|DELETE)/u.test(sql)));}
 for(const action of ['start','retry','complete','interrupt']){const f=commandFixture(action,{tagged:action==='complete'||action==='interrupt'});await f.run();assert.equal(f.hoursChecks(),0);assert.equal(f.executed(),1);}
});
test('changing provisional hours metadata never changes accepted catalog revision',async()=>{
 let observation=0;const service=load('queueSelectionCaptureV4.js',{'./queueServiceHoursService':{readWindow:async()=>({status:'open',observedAt:String(++observation),timezone:'Asia/Manila',opensAt:null,closesAt:null,remainingWholeMinutes:30-observation,provisional:true})},'./queueSelectionCapture':{readCatalog:async()=>({catalogRevision:'stable-legacy',observedAt:'server',workflow:{mode:'linear'},services:[],quote:{}})}});
 const client={query:async()=>({rows:[]})};const first=await service.readCatalog(client,scope),second=await service.readCatalog(client,scope);assert.equal(first.catalogRevision,second.catalogRevision);assert.notEqual(first.serviceHoursWindow.observedAt,second.serviceHoursWindow.observedAt);
});
function ledgerFixture({at='2026-10-20T08:30:00.000Z',tagged=true,action='reserve'}={}){
 const queries=[];const item={...captured().items[0],quantity:1,stageId:'stage',resource:{poolId:'100',poolRevision:1,requirementRevision:1,unitsRequired:1,totalUnits:1},...(tagged?{storeHoursEnforcementVersion:1}:{})};
 const p={contract_version:4,ticket_id:'ticket',items:[item],workflow_configuration_revision:'1',revision:'1',stage_id:'stage',stage_attempt_id:'attempt',status:'called',join_channel:'vendor',service_counter_id:'1',observed_at:new Date(at)};
 const child={id:'child',selection_id:'r',selection_kind:'resource',stage_id:'stage',pool_id:'100',duration_minutes:30,units:1,state:action==='reserve'?'waiting':'protected',snapshot:item};
 const group={id:'group',state:'protected',plan_revision:'1',expires_at:new Date('2026-10-20T08:35:00Z'),expected_members:[{childAttemptId:'child',reservationId:'reservation'}]};
 const client={query:async(sql,args)=>{queries.push({sql,args});if(sql.includes('SELECT timezone,clock_timestamp()'))return {rows:[{timezone:'Asia/Manila',observed_at:new Date('2026-10-20T08:31:00Z')}]};if(sql.includes('SELECT p.*,p.revision'))return {rows:[p]};if(sql.includes('SELECT c.*,c.revision'))return {rows:[child]};if(sql.includes('SELECT *,id::text FROM location_resource_pools'))return {rows:[{id:'100',revision:1,tracking_enabled:true,capacity:4}]};if(sql.includes('SELECT * FROM service_resource_requirements'))return {rows:[{pool_id:'100',revision:1,units_required:1}]};if(sql.includes('SELECT * FROM queue_reservation_groups WHERE id='))return {rows:[group]};if(sql.includes('SELECT * FROM queue_reservation_groups WHERE tenant_id'))return {rows:[]};if(sql.includes('count(*)::int+1'))return {rows:[{attempt:1}]};if(sql.includes('SELECT *,id::text FROM resource_ledger_reservations WHERE group_id'))return {rows:[{id:'reservation',child_attempt_id:'child',state:'protected'}]};if(sql.includes('INSERT INTO resource_ledger_reservations'))return {rows:[{id:'reservation'}]};if(sql.includes('INSERT INTO resource_allocations'))return {rows:[{id:'allocation'}]};return {rows:[]};}};
 const helper=load('queueServiceHoursService.js',{'../repositories/storeLocations':{listHoursByLocationId:async(_id,options)=>{assert.equal(options.client,client);return [{weekday:2,opensAt:'09:00',closesAt:'17:00',isClosed:false}];}},'./queueWorkflowService':{readVersion:async()=>captured().workflow},'./queueStageService':{latestStages:async()=>[{id:'attempt',stage_id:'stage',ordinal:1,state:'called'}]}});
 const ledger=load('../repositories/queueSelectionLedger.js',{'../services/queueServiceHoursService':helper});
 return {queries,p,run:()=>action==='reserve'?ledger.reserve(client,['1','10'],'ticket'):ledger.allocate(client,['1','10'],'ticket','group')};
}
test('final ledger guard uses recorded clock: exact-close reservation/allocation pass; 1ms drift rejects before writes',async()=>{
 core.assertFits(core.windowAt({now:'2026-10-20T08:29:59Z',timezone:'Asia/Manila',hours:[{weekday:2,opensAt:'09:00',closesAt:'17:00',isClosed:false}]}),30);
 for(const action of ['reserve','allocate']){
  const exact=ledgerFixture({action});await exact.run();const write=exact.queries.find(q=>q.sql.includes(action==='reserve'?'INSERT INTO resource_ledger_reservations':'INSERT INTO resource_allocations'));
  assert.equal(write.args[7].toISOString(),'2026-10-20T08:30:00.000Z');assert.equal(write.args[8].toISOString(),'2026-10-20T09:00:00.000Z');
  const late=ledgerFixture({action,at:'2026-10-20T08:30:00.001Z'});await assert.rejects(late.run(),{code:'SERVICE_DURATION_EXCEEDS_STORE_HOURS'});assert.ok(late.queries.every(q=>!/^\s*(UPDATE|INSERT|DELETE)/u.test(q.sql)));
  const legacy=ledgerFixture({action,at:'2026-10-20T08:30:00.001Z',tagged:false});await legacy.run();assert.equal(legacy.queries.filter(q=>q.sql.includes('SELECT timezone,clock_timestamp()')).length,0);
 }
});

test('successful command receipt replay never rechecks later hours or repeats execution',async()=>{for(const action of ['call','start','retry']){const f=commandFixture(action,{replay:true});const result=await f.run();assert.equal(result.plan.id,'already-committed');assert.equal(f.hoursChecks(),0);assert.equal(f.executed(),0);assert.equal(f.queries.length,1);}});

test('linked version 2 Call and Start overlap one service and preserve the next service',async()=>{
 const now=new Date('2026-10-20T07:30:00.000Z');
 const roots=['a','b','c'].map((id,index)=>({selectionId:id,selectionKind:'resource',serviceSelectionId:index===2?'later':'service',serviceId:'1',stageId:'stage',durationMinutes:index===2?30:60,
  bookingScheduleVersion:2,storeHoursEnforcementVersion:1,resourceMemberId:`member-${id}`,
  resource:{poolId:'100',poolRevision:1,requirementRevision:1,unitsRequired:1,totalUnits:1},resourceMemberRevision:1}));
 const p={source:'booking',booking_id:null,contract_version:4,execution_mode:'sequential',ticket_id:'ticket',items:roots,
  workflow_configuration_revision:'1',revision:'1',stage_id:'stage',stage_attempt_id:'attempt',status:'called',join_channel:'vendor',
  service_counter_id:'1',observed_at:now};
 const children=roots.map(item=>({id:`child-${item.selectionId}`,selection_id:item.selectionId,selection_kind:'resource',stage_id:'stage',
  stage_attempt_id:'attempt',plan_revision:'1',pool_id:'100',duration_minutes:item.durationMinutes,units:1,resource_member_id:item.resourceMemberId,
  state:'waiting',snapshot:item,revision:'1'}));
 const group={id:'group',state:'protected',plan_revision:'1',expires_at:new Date('2026-10-20T09:05:00.000Z'),expected_members:[]};
 const reservations=[],allocations=[],queries=[];
 const allocationGroup={id:null,expected_members:[],released_at:null};
 const client={query:async(sql,args=[])=>{
  queries.push({sql,args});
  if(sql.includes('SELECT timezone,clock_timestamp()'))return {rows:[{timezone:'Asia/Manila',observed_at:now}]};
  if(sql.includes('SELECT p.*,p.revision'))return {rows:[p]};
  if(sql.includes('SELECT c.*,c.revision'))return {rows:children};
  if(sql.includes('SELECT *,id::text FROM location_resource_pools'))return {rows:[{id:'100',revision:1,tracking_enabled:true,capacity:4}]};
  if(sql.includes('SELECT * FROM service_resource_requirements'))return {rows:[{pool_id:'100',revision:1,units_required:1}]};
  if(sql.includes('SELECT * FROM resource_pool_members'))return {rows:[{is_active:true,revision:1}]};
  if(sql.includes('SELECT units,resource_member_id FROM resource_allocations'))return {rows:allocations.filter(row=>!row.released_at)};
  if(sql.includes('SELECT units,resource_member_id,starts_at,ends_at FROM resource_ledger_reservations'))return {rows:reservations.filter(row=>row.state==='protected'&&row.starts_at<args[4]&&row.ends_at>args[3]&&row.group_id!==args[5])};
  if(sql.includes('SELECT * FROM queue_reservation_groups WHERE tenant_id'))return {rows:[]};
  if(sql.includes('SELECT * FROM queue_reservation_groups WHERE id='))return {rows:[group]};
  if(sql.includes('SELECT g.* FROM queue_allocation_groups'))return {rows:args[0]===allocationGroup.id?[allocationGroup]:[]};
  if(sql.includes('SELECT *,id::text FROM resource_allocations WHERE group_id'))return {rows:allocations};
  if(sql.includes('SELECT count(*)::int AS total'))return {rows:[{total:allocations.length,resolved:allocations.filter(row=>row.released_at).length,
   completed:allocations.filter(row=>row.outcome==='completed').length,interrupted:0}]};
  if(sql.includes('SELECT state,count(*)::int AS n FROM queue_child_attempts'))return {rows:[...new Set(children.map(child=>child.state))].map(state=>({state,n:children.filter(child=>child.state===state).length}))};
  if(sql.includes('INSERT INTO queue_reservation_groups')){group.id=args[0];group.expires_at=args[6];return {rows:[]};}
  if(sql.includes('SELECT count(*)::int+1'))return {rows:[{n:1}]};
  if(sql.includes('INSERT INTO resource_ledger_reservations')){const row={id:`reservation-${reservations.length+1}`,child_attempt_id:args[12],resource_member_id:args[11],units:1,starts_at:args[7],ends_at:args[8],group_id:args[9],state:'protected'};reservations.push(row);return {rows:[{id:row.id}]};}
  if(sql.includes('UPDATE queue_child_attempts SET state=\'protected\'')){children.find(row=>row.id===args[0]).state='protected';return {rows:[]};}
  if(sql.includes('UPDATE queue_reservation_groups SET expected_members')){group.expected_members=JSON.parse(args[1]);return {rows:[]};}
  if(sql.includes('SELECT *,id::text FROM resource_ledger_reservations WHERE group_id'))return {rows:reservations};
  if(sql.includes('INSERT INTO resource_allocations')){const row={id:`allocation-${allocations.length+1}`,child_attempt_id:args[12],resource_member_id:args[11],units:1};allocations.push(row);return {rows:[{id:row.id}]};}
  if(sql.includes('INSERT INTO queue_allocation_groups')){allocationGroup.id=args[0];return {rows:[]};}
  if(sql.includes('UPDATE queue_allocation_groups SET expected_members')){allocationGroup.expected_members=JSON.parse(args[1]);return {rows:[]};}
  if(sql.includes('UPDATE resource_allocations SET released_at')){Object.assign(allocations.find(row=>row.id===args[0]),{released_at:args[1],outcome:args[2]});return {rows:[]};}
  if(sql.includes('UPDATE queue_child_attempts SET state=$2')){children.find(row=>row.id===args[0]).state=args[1];return {rows:[]};}
  if(sql.includes('UPDATE resource_ledger_reservations SET state=\'converted\'')){reservations.find(row=>row.id===args[0]).state='converted';return {rows:[]};}
  if(sql.includes('UPDATE queue_child_attempts SET state=\'in_service\'')){children.find(row=>row.id===args[0]).state='in_service';return {rows:[]};}
  if(sql.includes('SELECT id::text,child_attempt_id::text FROM resource_ledger_reservations WHERE group_id'))return {rows:reservations.filter(row=>row.state==='protected')};
  return {rows:[]};
 }};
 const helper=load('queueServiceHoursService.js',{'../repositories/storeLocations':{listHoursByLocationId:async()=>[{weekday:2,opensAt:'09:00',closesAt:'17:00',isClosed:false}]},
  './queueWorkflowService':{readVersion:async()=>({mode:'linear',stages:[]})},
  './queueStageService':{latestStages:async()=>[{id:'attempt',stage_id:'stage',ordinal:1,state:'called'}]}});
 const ledger=load('../repositories/queueSelectionLedger.js',{'../services/queueServiceHoursService':helper,
  '../services/bookingScheduledCapacityV4':{readFuturePromises:async()=>[]}});
 await ledger.reserve(client,['1','10'],'ticket');
 assert.deepEqual(reservations.map(row=>row.starts_at.toISOString()),[now.toISOString(),now.toISOString(),'2026-10-20T08:30:00.000Z']);
 assert.equal(group.expected_members.length,3);
 assert.equal(queries.find(query=>query.sql.includes('INSERT INTO queue_reservation_groups')).args[6].toISOString(),'2026-10-20T09:05:00.000Z');
 await ledger.allocate(client,['1','10'],'ticket',group.id);
 assert.equal(allocations.length,2);
 assert.deepEqual(children.map(child=>child.state),['in_service','in_service','protected']);
 await assert.rejects(ledger.completeAll(client,['1','10'],'ticket',{allocationGroupId:'wrong'}),{code:'INVALID_STATE'});
 assert.deepEqual(children.map(child=>child.state),['in_service','in_service','protected']);
 const first=await ledger.releaseChild(client,['1','10'],'ticket',{
  childAttemptId:'child-a',expectedChildRevision:'1',allocationGroupId:allocationGroup.id,outcome:'completed'});
 assert.equal(first.stageCompleted,false);
 assert.deepEqual(children.map(child=>child.state),['completed','in_service','protected']);
 assert.equal(queries.some(query=>query.sql==='SAVEPOINT sequential_next_activation'),false);
 await assert.rejects(ledger.sequentialNextState(client,['1','10'],'ticket'),{code:'INVALID_STATE'});
 children[1].state='completed';allocations.forEach(row=>row.released_at=now);
 p.stage_started_at=now;
 const next=await ledger.sequentialNextState(client,['1','10'],'ticket');
 assert.deepEqual(next.nextChildren.map(child=>child.selection_id),['c']);
});

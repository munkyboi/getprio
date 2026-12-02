const locations = require('../repositories/storeLocations');
const {resolveEffectiveStoreInterval} = require('./queueDayTime');
const {normalizeTimeZone} = require('../utils/timezones');

function unavailable(message = 'The service request hours could not be verified. Refresh before continuing.') {
  return Object.assign(new Error(message), {code:'STORE_HOURS_UNAVAILABLE',statusCode:409});
}
function windowAt({now,timezone,hours}) {
  const observed = new Date(now);
  if (!Number.isFinite(observed.getTime())) throw unavailable();
  const zone = normalizeTimeZone(timezone);
  const result = {status:'unavailable',observedAt:observed.toISOString(),timezone:zone,
    opensAt:null,closesAt:null,remainingWholeMinutes:null,provisional:true};
  try {
    const interval = resolveEffectiveStoreInterval({now:observed,timezone:zone,hours});
    if (!interval) return {...result,status:'closed'};
    return {...result,status:'open',opensAt:interval.opensAt.toISOString(),closesAt:interval.closesAt.toISOString(),
      remainingWholeMinutes:Math.max(0,Math.floor((interval.closesAt.getTime()-observed.getTime())/60000))};
  } catch { return result; }
}
async function readWindow(client,scope,{observedAt}={}) {
  // Callers already hold the normal authorized branch transaction lock. Read
  // clock_timestamp AFTER that lock; transaction-start time may be stale.
  const row = (await client.query('SELECT timezone,clock_timestamp() AS observed_at FROM store_locations WHERE tenant_id=$1 AND id=$2',
    [scope.tenantId,scope.locationId])).rows[0];
  if (!row) throw unavailable();
  // observedAt is INTERNAL only: ledger guards bind to their DB-generated
  // p.observed_at, the exact timestamp written on reservations/allocations.
  const hours = await locations.listHoursByLocationId(scope.locationId,{client});
  return windowAt({now:observedAt===undefined?row.observed_at:observedAt,timezone:row.timezone,hours});
}
function stageDurations(items,workflow,executionMode='parallel') {
  if (!Array.isArray(items)||!items.length||!workflow||!['linear','multi_station'].includes(workflow.mode)) throw unavailable();
  const ids = new Set();
  for (const item of items) {
    if (!item||typeof item.selectionId!=='string'||!item.selectionId||ids.has(item.selectionId)
      ||!['resource','extra'].includes(item.selectionKind)||!Number.isSafeInteger(item.durationMinutes)
      ||item.durationMinutes<1||item.durationMinutes>480) throw unavailable();
    ids.add(item.selectionId);
  }
  const roots=items.filter(item=>item.selectionKind==='resource');
  if (!roots.length) throw unavailable();
  const stages=workflow.mode==='linear'?[{stageId:null}]:workflow.stages;
  if (!Array.isArray(stages)||!stages.length||stages.length>20) throw unavailable();
  const stageIds=new Set(),serviceIds=new Set();
  if (workflow.mode==='multi_station') for(const stage of stages) {
    if (!stage||typeof stage.stageId!=='string'||!stage.stageId||stageIds.has(stage.stageId)
      ||!Array.isArray(stage.serviceIds)||!stage.serviceIds.length
      ||Object.hasOwn(stage,'dependsOn')||Object.hasOwn(stage,'dependencies')) throw unavailable();
    stageIds.add(stage.stageId);
    for(const serviceId of stage.serviceIds){if(serviceIds.has(serviceId))throw unavailable();serviceIds.add(serviceId);}
  }
  for(const root of roots) {
    if (typeof root.serviceSelectionId!=='string'||!root.serviceSelectionId||typeof root.serviceId!=='string') throw unavailable();
    if (workflow.mode==='multi_station' && !stages.some(stage=>stage.stageId===root.stageId&&stage.serviceIds.includes(root.serviceId))) throw unavailable();
  }
  for(const extra of items.filter(item=>item.selectionKind==='extra')) {
    const parent=roots.find(root=>root.selectionId===extra.parentResourceSelectionId);
    if (!parent||extra.serviceSelectionId!==parent.serviceSelectionId||extra.durationMinutes>parent.durationMinutes
      ||(workflow.mode==='multi_station'&&extra.stageId!==parent.stageId)) throw unavailable();
  }
  return stages.flatMap(stage=>{
    const selected=workflow.mode==='linear'?roots:roots.filter(root=>root.stageId===stage.stageId);
    // Version 2 booking services run their members together and then advance.
    // Older sequential plans retain one resource at a time; extras overlap parents.
    const serviceGroups=executionMode==='sequential'?bookingServiceStageGroups(items):null;
    let minutes;
    if (executionMode==='sequential') {
      if (serviceGroups) {
        minutes=serviceGroups.reduce((sum,group)=>sum+Math.max(0,...group.filter(item=>selected.includes(item)).map(item=>item.durationMinutes)),0);
      } else {
        minutes=selected.reduce((sum,item)=>sum+item.durationMinutes,0);
      }
    } else {
      minutes=Math.max(...selected.map(item=>item.durationMinutes));
    }
    return selected.length?[{stageId:stage.stageId,durationMinutes:minutes}]:[];
  });
}
// Version 2 is an immutable booking snapshot contract. Older sequential queue
// plans intentionally retain one resource per stage.
function bookingServiceStageGroups(items) {
  if (!Array.isArray(items)) throw unavailable();
  const versions=new Set(items.map(item=>item?.bookingScheduleVersion??1));
  if(versions.size!==1 || ![1,2].includes([...versions][0])) throw unavailable('The booking schedule version needs reconciliation.');
  if(!versions.has(2)) return null;
  const groups=new Map();
  for(const item of items.filter(item=>item.selectionKind==='resource')) {
    if(typeof item.serviceSelectionId!=='string'||!item.serviceSelectionId) throw unavailable('The booking service stage needs reconciliation.');
    const group=groups.get(item.serviceSelectionId)||[];
    group.push(item);
    groups.set(item.serviceSelectionId,group);
  }
  return [...groups.values()];
}
function durationMinutes(items,workflow,executionMode='parallel') {
  return stageDurations(items,workflow,executionMode).reduce((sum,stage)=>sum+stage.durationMinutes,0);
}
function assertFits(window,minutes) {
  if (!Number.isSafeInteger(minutes)||minutes<1||window?.status==='unavailable') throw unavailable();
  const start=new Date(window?.observedAt).getTime(),close=new Date(window?.closesAt).getTime();
  if (window?.status!=='open'||!Number.isFinite(start)||!Number.isFinite(close)||start+minutes*60000>close) {
    throw Object.assign(new Error('The selected duration must finish within the current store hours. Choose a shorter duration or try another operating window.'),
      {code:'SERVICE_DURATION_EXCEEDS_STORE_HOURS',statusCode:409,serviceHoursWindow:window});
  }
  return window;
}
async function assertPlanFits(client,scope,items,workflow,executionMode='parallel') {
  const minutes=durationMinutes(items,workflow,executionMode);
  return assertFits(await readWindow(client,scope),minutes);
}
function provenance(items) {
  if (!Array.isArray(items)||!items.some(item=>item&&Object.hasOwn(item,'storeHoursEnforcementVersion'))) return 'historical';
  if (!items.length||items.some(item=>!item||item.storeHoursEnforcementVersion!==1)) throw unavailable('The request hours-policy snapshot needs reconciliation. Refresh before continuing.');
  return 'enforced';
}
function tagItems(items) {
  for (const item of items) item.storeHoursEnforcementVersion=1;
  return items;
}
function remainingDuration(items,workflow,attempts,current,{retrySelectionId,executionMode='parallel',serviceStageStart=false}={}) {
  const durations=stageDurations(items,workflow,executionMode);
  const required=workflow.mode==='linear'?[items[0]?.stageId]:durations.map(stage=>stage.stageId);
  if (required.length!==durations.length||required.some(id=>typeof id!=='string'||!id)||!Array.isArray(attempts)||attempts.length!==required.length) throw unavailable();
  const ordered=required.map((stageId,index)=>{
    const matches=attempts.filter(row=>row.stage_id===stageId);
    if(matches.length!==1||Number(matches[0].ordinal)!==index+1)throw unavailable();
    return matches[0];
  });
  const index=ordered.findIndex(row=>row.id===current.id&&row.stage_id===current.stage_id);
  if(index<0||ordered.some((row,at)=>at<index?row.state!=='completed':at>index&&row.state!=='pending'))throw unavailable();
  let currentMinutes=durations[index].durationMinutes;
  if(retrySelectionId!==undefined){
    const stageRoots=items.filter(item=>item.selectionKind==='resource'&&item.stageId===current.stage_id);
    const retryIndex=stageRoots.findIndex(item=>item.selectionId===retrySelectionId);
    if(retryIndex<0)throw unavailable();
    const groups=executionMode==='sequential'?bookingServiceStageGroups(stageRoots):null;
    if (executionMode==='sequential') {
      if (groups) {
        const remainingGroups=groups.slice(groups.findIndex(group=>group.some(item=>item.selectionId===retrySelectionId)));
        currentMinutes=remainingGroups.reduce((sum,group,index)=>{
          const groupMinutes=index===0&&!serviceStageStart
            ?stageRoots[retryIndex].durationMinutes
            :Math.max(...group.map(item=>item.durationMinutes));
          return sum+groupMinutes;
        },0);
      } else {
        currentMinutes=stageRoots.slice(retryIndex).reduce((sum,item)=>sum+item.durationMinutes,0);
      }
    } else {
      currentMinutes=stageRoots[retryIndex].durationMinutes;
    }
  }
  return currentMinutes+durations.slice(index+1).reduce((sum,stage)=>sum+stage.durationMinutes,0);
}
async function assertRemainingPlanFits(client,scope,plan,current,{retryChildId,retrySelectionId,observedAt}={}) {
  if (provenance(plan.items)!=='enforced') return;
  const workflow=await require('./queueWorkflowService').readVersion(client,scope,plan.workflow_configuration_revision);
  const attempts=await require('./queueStageService').latestStages(client,scope,plan.ticket_id);
  if(current.stage_id!==plan.stage_id||current.id!==plan.stage_attempt_id)throw unavailable();
  let serviceStageStart=false;
  if(retryChildId!==undefined){
    const child=(await client.query(`SELECT selection_id,selection_kind,stage_id,state,plan_revision::text FROM queue_child_attempts
      WHERE tenant_id=$1 AND location_id=$2 AND ticket_id=$3 AND id=$4 AND is_current=TRUE`,
      [scope.tenantId,scope.locationId,plan.ticket_id,retryChildId])).rows[0];
    if(!child||child.selection_kind!=='resource'||child.stage_id!==current.stage_id||child.plan_revision!==String(plan.revision))throw unavailable();
    retrySelectionId=child.selection_id;
    serviceStageStart=child.state==='protected';
  }
  return assertFits(await readWindow(client,scope,{observedAt}),remainingDuration(plan.items,workflow,attempts,current,{retrySelectionId,executionMode:plan.execution_mode||'parallel',serviceStageStart}));
}
async function assertLedgerPlanFits(client,tuple,plan,children,{retry=false}={}) {
  if(plan.contract_version!==4||provenance(plan.items)!=='enforced')return;
  const roots=retry?children.filter(child=>child.selection_kind==='resource'):[];
  if(retry&&roots.length!==1)throw unavailable();
  return assertRemainingPlanFits(client,{tenantId:String(tuple[0]),locationId:String(tuple[1])},plan,
    {id:plan.stage_attempt_id,stage_id:plan.stage_id},
    {observedAt:plan.observed_at,...(retry?{retrySelectionId:roots[0].selection_id}:{})});
}
module.exports={assertLedgerPlanFits,windowAt,readWindow,stageDurations,durationMinutes,assertFits,assertPlanFits,provenance,tagItems,remainingDuration,assertRemainingPlanFits,bookingServiceStageGroups};

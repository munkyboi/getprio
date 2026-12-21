const {createHash}=require('node:crypto');
const captureV4=require('./queueSelectionCaptureV4');
const future=require('./bookingScheduledCapacityV4');
const time=require('./queueDayTime');
const queueTypes=require('./queueTypeService');
const minimum=require('./queueResourceMinimumFeasibility');
const entitlements=require('./entitlementAdmissionService');
const priceAdmission=require('./resourceBookingPriceAdmission');
const {isValidTimeZone}=require('../utils/timezones');
const {normalizePhilippineMobileNumber}=require('../utils/phone');
const {instant}=require('./bookingSelectionContractV4');
const {bookingArrivalReady}=require('./queueDispatchRules');
function fail(code,message,statusCode=409){throw Object.assign(new Error(message),{code,statusCode});}
function enabled(){return process.env.BOOKING_SELECTION_V4_ENABLED==='1';}
function productionScopes(source){
 const raw=source.BOOKING_SELECTION_V4_PRODUCTION_SCOPES;
 if(typeof raw!=='string'||raw.length>1024)return null;
 if(raw==='')return new Set();
 const entries=raw.split(',');
 if(entries.length>64)return null;
 const scopes=new Set();
 for(const entry of entries){
  const match=/^([1-9]\d{0,18}):([1-9]\d{0,18})$/u.exec(entry);
  if(!match||BigInt(match[1])>9223372036854775807n||BigInt(match[2])>9223372036854775807n||scopes.has(entry))return null;
  scopes.add(entry);
 }
 return scopes;
}
function scopeAllowed(scope,source=process.env){
 if(source.BOOKING_SELECTION_V4_ENABLED!=='1')return false;
 if(source.NODE_ENV!=='production')return true;
 const tenantId=String(scope?.tenantId??''),locationId=String(scope?.locationId??'');
 if(!/^[1-9]\d{0,18}$/u.test(tenantId)||!/^[1-9]\d{0,18}$/u.test(locationId)||BigInt(tenantId)>9223372036854775807n||BigInt(locationId)>9223372036854775807n)return false;
 const scopes=productionScopes(source);
 return scopes?.size===0||scopes?.has(`${tenantId}:${locationId}`)===true;
}
function assertEnabled(){if(!enabled())fail('BOOKING_V4_NOT_ENABLED','Resource bookings are not enabled for this location.');}
const disabledCatalog=()=>({contractVersion:4,enabled:false,services:[]});
async function readiness(client,scope){
 if(!scopeAllowed(scope))return{ready:false,serviceIds:new Set()};
 const queue=await queueTypes.execution(client,scope,{lock:false});
 if(queue.type!=='resource'||queue.capabilities.resource!==true||queue.policy?.lifecycle?.state!=='active'||queue.policy?.features?.booking?.enabled!==true)
   return{ready:false,serviceIds:new Set()};
 try{await entitlements.admit({tenantId:scope.tenantId,featureKey:'booking',mode:'create',client});}
 catch(error){if(error.statusCode===403)return{ready:false,serviceIds:new Set()};throw error;}
 const raw=await captureV4.readCatalog(client,scope);
 if(raw.workflow.mode!=='linear')return{ready:false,serviceIds:new Set()};
 const rows=(await client.query(`SELECT s.id::text,s.name,s.slug,r.pool_id::text,r.units_required,p.capacity,p.tracking_enabled,
   to_jsonb(p)->>'archived_at' AS archived_at,q.configuration,
   (SELECT count(*)::int FROM resource_pool_members m WHERE m.tenant_id=p.tenant_id AND m.location_id=p.location_id AND m.pool_id=p.id AND m.is_active AND (to_jsonb(m)->>'archived_at') IS NULL) AS active_members
   FROM vendor_services s JOIN location_services l ON(l.service_id,l.tenant_id)=(s.id,s.tenant_id)
   JOIN service_resource_requirements r ON(r.service_id,r.tenant_id,r.location_id)=(s.id,s.tenant_id,l.location_id)
   JOIN location_resource_pools p ON(p.id,p.tenant_id,p.location_id)=(r.pool_id,r.tenant_id,r.location_id)
   LEFT JOIN queue_service_policies q ON(q.service_id,q.tenant_id,q.location_id)=(s.id,s.tenant_id,l.location_id)
   WHERE s.tenant_id=$1 AND l.location_id=$2 AND s.is_active AND l.is_active ORDER BY s.id`,[scope.tenantId,scope.locationId])).rows;
 const choices=new Map(raw.services.map(service=>[service.id,service]));
 const eligible=rows.filter(row=>choices.get(row.id)?.resourceReady&&minimum.evaluate(row,rows,{workflow:raw.workflow}).requestable);
 return{ready:eligible.length>0,serviceIds:new Set(eligible.map(row=>row.id)),rows:eligible,raw};
}
async function assertReady(client,scope,serviceIds){
 const state=await readiness(client,scope);
 if(!state.ready||serviceIds?.some(id=>!state.serviceIds.has(String(id))))fail('BOOKING_V4_NOT_ENABLED','Resource bookings are not enabled for this location.');
 return state;
}
function scopeOf(booking){return{tenantId:String(booking.tenantId),locationId:String(booking.locationId)};}
function version(service){return createHash('sha256').update(JSON.stringify([service.id,service.durationPolicy])).digest('hex');}
function pricedVersion(catalogRevision,rows){return createHash('sha256').update(JSON.stringify({catalogRevision,prices:rows.map(row=>[
  row.id,row.price_amount_cents,row.location_price_amount_cents,row.currency,row.pricing_basis,row.service_updated_at,row.location_updated_at
])})).digest('hex');}
async function pricingRows(client,scope){
 return(await client.query(`SELECT s.id::text,s.name,s.slug,s.manual_payment_required,s.price_amount_cents,
   l.price_amount_cents AS location_price_amount_cents,s.currency,
   COALESCE(to_jsonb(s)->>'pricing_basis','flat_per_booking') AS pricing_basis,
   s.updated_at::text AS service_updated_at,l.updated_at::text AS location_updated_at
   FROM vendor_services s JOIN location_services l ON(l.service_id,l.tenant_id)=(s.id,s.tenant_id)
   WHERE s.tenant_id=$1 AND l.location_id=$2 AND s.is_active AND l.is_active ORDER BY s.id`,
   [scope.tenantId,scope.locationId])).rows;
}
function serviceChoice(service){
 return {id:service.id,name:service.name,assignment:service.assignmentPolicy.mode,
   duration:{baseMinutes:service.durationPolicy.baseMinutes,minCount:service.durationPolicy.minCount,maxCount:service.durationPolicy.maxCount,
     stepCount:service.durationPolicy.stepCount,defaultCount:service.durationPolicy.defaultCount,visible:service.durationPolicy.visible,version:version(service)},
   resourceReady:service.resourceReady,quantityMax:service.quantityMax,
   resources:service.resourceMembers.map(member=>({id:member.id,name:member.name,enabled:member.isActive!==false&&!member.archivedAt})),
   extras:service.extras.map(extra=>({serviceId:extra.serviceId,required:extra.selectionRequirement==='required'}))};
}
async function catalog(client,scope){
 const state=await readiness(client,scope);
 if(!state.ready)return disabledCatalog();
 const {raw}=state;
 const priceStatuses=await priceAdmission.statuses(client,scope,raw);
 const prices=await pricingRows(client,scope);
 const rates=new Map(prices.map(row=>[row.id,row]));
 const mapped=state.rows;
 const slugs=new Map(mapped.map(row=>[row.id,row]));
 const offered=priceAdmission.catalogOfferings(raw,state.serviceIds,priceStatuses);
 return{contractVersion:4,enabled:true,resourceServiceIds:mapped.map(row=>row.id),resourceServiceSlugs:mapped.map(row=>row.slug),blockedServices:offered.blockedServices,catalogVersion:pricedVersion(raw.catalogRevision,prices),services:offered.services.map(service=>({...serviceChoice(service),slug:slugs.get(service.id)?.slug,manualPaymentRequired:Boolean(rates.get(service.id)?.manual_payment_required),pricingBasis:rates.get(service.id)?.pricing_basis||'flat_per_booking',unitPriceAmountCents:rates.get(service.id)?.location_price_amount_cents??rates.get(service.id)?.price_amount_cents??null,currency:rates.get(service.id)?.currency||'PHP'}))};
}
async function configurationSummary(client,tenantId){
 const rows=(await client.query(`SELECT l.id::text,l.slug,r.service_id::text,p.tracking_enabled,to_jsonb(p)->>'archived_at' AS archived_at
 FROM store_locations l LEFT JOIN service_resource_requirements r ON(r.tenant_id,r.location_id)=(l.tenant_id,l.id)
 LEFT JOIN location_resource_pools p ON(p.id,p.tenant_id,p.location_id)=(r.pool_id,r.tenant_id,r.location_id)
 WHERE l.tenant_id=$1 ORDER BY l.id,r.service_id`,[tenantId])).rows,result=[];
 for(const locationId of [...new Set(rows.map(row=>row.id))]){
   const raw=await captureV4.readCatalog(client,{tenantId:String(tenantId),locationId});
   const ready=await readiness(client,{tenantId:String(tenantId),locationId});
   for(const row of rows.filter(row=>row.id===locationId&&row.service_id)){
     const service=raw.services.find(service=>service.id===row.service_id);
     result.push({locationSlug:row.slug,serviceId:row.service_id,contractVersion:4,capabilityEnabled:ready.serviceIds.has(row.service_id),resourceConfigured:true,
       ready:Boolean(service?.resourceReady&&raw.workflow.mode==='linear'&&row.tracking_enabled&&!row.archived_at),
       assignment:service?.assignmentPolicy.mode||null,duration:service?{baseMinutes:service.durationPolicy.baseMinutes,defaultCount:service.durationPolicy.defaultCount}:null,
       extrasCount:service?.extras.length||0,workflowSupported:raw.workflow.mode==='linear'});
   }
 }
 return{locations:result};
}
async function resolvePublicScope(tenantSlug,locationSlug,{catalogOnly=false}={}){
 const tenant=await require('../repositories/tenants').findTenantBySlug(tenantSlug,{activeOnly:true});
 if(!tenant||!tenant.publicProfileEnabled||tenant.vendorApprovalStatus!=='approved')fail('BOOKING_NOT_FOUND','Booking location not found.',404);
 const location=await require('../repositories/storeLocations').findLocationByTenantAndSlug(tenant._id,locationSlug);
 if(!location?.isActive)fail('BOOKING_NOT_FOUND','Booking location not found.',404);
 const scope={tenantId:String(tenant._id),locationId:String(location._id)};
 if(!catalogOnly)await require('./entitlementAdmissionService').admit({tenantId:tenant._id,featureKey:'booking',mode:'create'});
 return scope;
}
async function slots(client,scope,body,booking=null){
 const readyState=booking?null:await assertReady(client,scope);
 const frozen=booking?await current(client,booking):null;
 const priceStatuses=readyState?await priceAdmission.statuses(client,scope,readyState.raw):null;
 if(!/^\d{4}-\d{2}-\d{2}$/u.test(body.date||''))fail('INVALID_BOOKING_DATE','Choose a booking date.',400);
 const location=(await client.query('SELECT timezone FROM store_locations WHERE tenant_id=$1 AND id=$2',[scope.tenantId,scope.locationId])).rows[0];
 if(!location||!isValidTimeZone(location.timezone))fail('BOOKING_HOURS_UNAVAILABLE','The location hours could not be verified.');
 const [year,month,day]=body.date.split('-').map(Number),start=time.localDateTimeToInstant({year,month,day,hour:0,minute:0},location.timezone),end=time.localDateTimeToInstant({...localDate({year,month,day},1),hour:0,minute:0},location.timezone),result=[];
 for(let at=start.getTime();at<end.getTime();at+=30*60000){
   const scheduledStartAt=new Date(at).toISOString();
   try{const snapshot=frozen?frozen.snapshot:await capturePlan(client,scope,{...body,scheduledStartAt},{readyState,priceStatuses});
     const executionMode=snapshot.executionMode||'parallel';
     if(frozen){await assertFrozenResources(client,booking,snapshot);await assertSchedule(client,scope,snapshot.captured.items,scheduledStartAt,{executionMode});}
     await future.assertFutureAdmission(client,scope,snapshot.captured.items,scheduledStartAt,{executionMode,lockPools:false,...(frozen?{excludeBookingId:booking?._id,excludeSelectionRevision:frozen.revision}:{})});
     const intervals=future.scheduledIntervals(snapshot.captured.items,scheduledStartAt,executionMode);
     result.push({startAt:scheduledStartAt,endAt:new Date(Math.max(...intervals.map(interval=>interval.endsAt.getTime()))).toISOString(),remainingCapacity:1,isAvailable:true});
   }catch(error){if(!['INVALID_BOOKING_START','BOOKING_DURATION_EXCEEDS_STORE_HOURS','BOOKING_TIME_UNAVAILABLE','BOOKING_RESOURCE_CONFLICT'].includes(error.code))throw error;}
 }
 return{slots:result,provisional:true};
}
async function publicDetails(client,booking){
 const record=await current(client,booking);if(!record)return null;
 let warning=null;try{await assertFrozenResources(client,booking,record.snapshot);await assertSchedule(client,scopeOf(booking),record.snapshot.captured.items,record.snapshot.scheduledStartAt,{allowPast:true,executionMode:record.snapshot.executionMode||'parallel'});}
 catch(error){if(!['BOOKING_HOURS_UNAVAILABLE','BOOKING_DURATION_EXCEEDS_STORE_HOURS','BOOKING_TIME_UNAVAILABLE','BOOKING_RESOURCE_NEEDS_REVIEW'].includes(error.code))throw error;warning='The booking needs staff review. Its reserved resources are kept until staff reschedule or cancel it.';}
 return{...display(record.snapshot),warning,amountPendingConfirmation:!record.snapshot.priceQuote};
}
function sanitizePublicSelections(input){
 if(!Array.isArray(input))fail('INVALID_BOOKING_SELECTION','Select services and resources.',400);
 const normalized=input.map(root=>{
   if(!root||typeof root!=='object'||Array.isArray(root)||!Array.isArray(root.resources))fail('INVALID_BOOKING_SELECTION','Review the selected service.',400);
   const convert=leaf=>{if(!leaf||typeof leaf.durationVersion!=='string'||!/^[a-f0-9]{64}$/u.test(leaf.durationVersion))fail('INVALID_BOOKING_SELECTION','Review the selected duration.',400);const value={...leaf,durationPolicyRevision:'1'};delete value.durationVersion;return value;};
   return{...root,resources:root.resources.map(leaf=>{const result=convert(leaf);if(!Array.isArray(leaf.extras))fail('INVALID_BOOKING_SELECTION','Review the selected extras.',400);result.extras=leaf.extras.map(convert);return result;})};
 });
 captureV4.validateSelections(normalized,{complete:true});return structuredClone(input);
}
function assertVerifiedSelections(verified,request){
 if(verified.selectionContractVersion!==4&&request.selectionContractVersion!==4)return;
 const normalize=value=>({selectionContractVersion:value.selectionContractVersion,catalogVersion:value.catalogVersion,serviceSelections:sanitizePublicSelections(value.serviceSelections),
   tenantSlug:String(value.tenantSlug||'').trim().toLowerCase(),locationSlug:String(value.locationSlug||'').trim().toLowerCase(),serviceSlug:String(value.serviceSlug||'').trim().toLowerCase(),
   scheduledStartAt:String(value.scheduledStartAt||'').trim(),customerName:String(value.customerName||'').trim(),customerEmail:String(value.customerEmail||'').trim().toLowerCase(),
   customerPhone:normalizePhilippineMobileNumber(value.customerPhone),notes:String(value.notes||'').trim(),notifyBySms:Boolean(value.notifyBySms),
   executionMode:value.executionMode||'parallel',bookingQuantity:Number(value.bookingQuantity||1),
   bundleItems:value.bundleItems?.map(item=>({serviceSlug:String(item.serviceSlug||'').trim().toLowerCase(),bookingQuantity:Number(item.bookingQuantity||1)}))});
 if(commandHash('verify',normalize(verified))!==commandHash('verify',normalize(request)))fail('BOOKING_VERIFICATION_MISMATCH','Your resource choices changed. Please verify this booking again.',400);
}
function normalizePublicSelections(input,raw){
 if(!Array.isArray(input)||!input.length||input.length>20)fail('INVALID_BOOKING_SELECTION','Select at least one service.',400);
 const services=new Map(raw.services.map(service=>[service.id,service]));
 const translate=(leaf,service,isExtra=false)=>{
   if(!leaf||typeof leaf!=='object'||Array.isArray(leaf))fail('INVALID_BOOKING_SELECTION','Review the resource selection.',400);
   const allowed=isExtra?['extraSelectionId','serviceId','quantity','durationCount','durationVersion','resourceMemberIds']:['resourceSelectionId','resourceMemberId','quantity','durationCount','durationVersion','extras'];
   if(Object.keys(leaf).some(key=>!allowed.includes(key))||leaf.durationVersion!==version(service))fail('BOOKING_CATALOG_CHANGED','The service settings changed. Review your choices.');
   const result={...leaf,durationPolicyRevision:service.durationPolicy.revision};delete result.durationVersion;
   if(!isExtra){if(!Array.isArray(leaf.extras))fail('INVALID_BOOKING_SELECTION','Select extras explicitly.',400);
     result.extras=leaf.extras.map(extra=>{const option=services.get(extra.serviceId);if(!option)fail('EXTRA_NOT_ELIGIBLE','An extra is no longer offered.');return translate(extra,option,true);});}
   return result;
 };
 return input.map(root=>{if(!root||typeof root!=='object'||Array.isArray(root))fail('INVALID_BOOKING_SELECTION','Review the selected service.',400);const service=services.get(root.serviceId);if(!service)fail('SERVICE_POLICY_REQUIRED','A selected service is no longer offered.');
   if(Object.keys(root).some(key=>!['serviceSelectionId','serviceId','resources'].includes(key))||!Array.isArray(root.resources))fail('INVALID_BOOKING_SELECTION','Review the service selection.',400);
   return{serviceSelectionId:root.serviceSelectionId,serviceId:root.serviceId,resources:root.resources.map(leaf=>translate(leaf,service))};});
}
function localDate(parts,days=0){const d=new Date(Date.UTC(parts.year,parts.month-1,parts.day)+days*time.DAY_MS);return{year:d.getUTCFullYear(),month:d.getUTCMonth()+1,day:d.getUTCDate(),weekday:d.getUTCDay()};}
function ruleInterval(rule,date,timezone){
 if(!rule.starts_at||!rule.ends_at)return{start:time.localDateTimeToInstant({...date,hour:0,minute:0},timezone),end:time.localDateTimeToInstant({...localDate(date,1),hour:0,minute:0},timezone)};
 const [sh,sm]=String(rule.starts_at).split(':').map(Number),[eh,em]=String(rule.ends_at).split(':').map(Number);
 return{start:time.localDateTimeToInstant({...date,hour:sh,minute:sm},timezone),end:time.localDateTimeToInstant({...localDate(date,rule.ends_next_day?1:0),hour:eh,minute:em},timezone)};
}
function covers(intervals,start,end){let cursor=start.getTime();for(const interval of intervals.sort((a,b)=>a.start-b.start)){if(interval.start.getTime()>cursor)break;cursor=Math.max(cursor,interval.end.getTime());if(cursor>=end.getTime())return true;}return false;}
function storeMinuteOpen(hour,weekday,minute){
 if(hour.weekday===weekday){
   if(hour.open<hour.close)return minute>=hour.open&&minute<hour.close;
   return minute>=hour.open;
 }
 return hour.weekday===(weekday+6)%7&&hour.close<=hour.open&&hour.close>0&&minute<hour.close;
}
function coversContinuousStoreHours(hours,start,end,timezone){
 const openHours=hours.filter(hour=>!hour.isClosed&&hour.opensAt&&hour.closesAt).map(hour=>{
   const [sh,sm]=String(hour.opensAt).split(':').map(Number),[eh,em]=String(hour.closesAt).split(':').map(Number);
   return{weekday:Number(hour.weekday),open:sh*60+sm,close:eh*60+em};
 });
 for(let timestamp=Math.floor(start.getTime()/time.MINUTE_MS)*time.MINUTE_MS;timestamp<end.getTime();timestamp+=time.MINUTE_MS){
   const parts=time.getZonedParts(new Date(timestamp),timezone),minute=parts.hour*60+parts.minute;
   if(!openHours.some(hour=>storeMinuteOpen(hour,parts.weekday,minute)))return false;
 }
 return start<end;
}
async function assertSchedule(client,scope,items,scheduledStartAt,{allowPast=false,executionMode='parallel'}={}){
 const intervals=future.scheduledIntervals(items,scheduledStartAt,executionMode);
 const intervalById=new Map(intervals.map(interval=>[interval.selectionId,interval]));
 const location=(await client.query('SELECT timezone,is_active,clock_timestamp() AS observed_at FROM store_locations WHERE tenant_id=$1 AND id=$2',[scope.tenantId,scope.locationId])).rows[0];
 if(!location?.is_active||!isValidTimeZone(location.timezone))fail('BOOKING_HOURS_UNAVAILABLE','The location hours could not be verified.');
 const hours=(await client.query('SELECT weekday,opens_at::text AS "opensAt",closes_at::text AS "closesAt",is_closed AS "isClosed" FROM store_hours WHERE location_id=$1 ORDER BY weekday,opens_at,id',[scope.locationId])).rows;
 for(const item of items){
   const {startsAt:itemStart,endsAt:itemEnd}=intervalById.get(item.selectionId);
   if(!allowPast&&itemStart<=new Date(location.observed_at))fail('INVALID_BOOKING_START','Choose a future booking time.',400);
   const end=itemEnd;
   if(!coversContinuousStoreHours(hours,itemStart,end,location.timezone))fail('BOOKING_DURATION_EXCEEDS_STORE_HOURS','Choose a time and duration that finish before closing.');
   const dates=[localDate(time.getZonedParts(itemStart,location.timezone),-1),localDate(time.getZonedParts(itemStart,location.timezone)),localDate(time.getZonedParts(end,location.timezone))];
   const uniqueDates=[...new Map(dates.map(date=>[time.formatBusinessDate(date),date])).values()];
   const exceptions=(await client.query(`SELECT exception_date::text,starts_at::text,ends_at::text,is_available FROM vendor_availability_exceptions
     WHERE tenant_id=$1 AND location_id=$2 AND (service_id IS NULL OR service_id=$3) AND exception_date=ANY($4::date[])`,
     [scope.tenantId,scope.locationId,item.serviceId,uniqueDates.map(time.formatBusinessDate)])).rows;
   const blocks=(await client.query(`SELECT weekday,starts_at::text,ends_at::text,ends_next_day FROM vendor_availability_blocks
     WHERE tenant_id=$1 AND location_id=$2 AND (service_id IS NULL OR service_id=$3) AND is_active`,[scope.tenantId,scope.locationId,item.serviceId])).rows;
   const positive=[],negative=[];
   for(const date of uniqueDates)for(const rule of exceptions.filter(row=>row.exception_date===time.formatBusinessDate(date))){const interval=ruleInterval(rule,date,location.timezone);(rule.is_available?positive:negative).push(interval);}
   if(negative.some(interval=>interval.start<end&&interval.end>itemStart))fail('BOOKING_TIME_UNAVAILABLE','This service is unavailable during the selected time.');
   if(blocks.length){const allowed=[...positive];for(const date of uniqueDates)for(const block of blocks.filter(row=>row.weekday===date.weekday))allowed.push(ruleInterval(block,date,location.timezone));
     if(!covers(allowed,itemStart,end))fail('BOOKING_TIME_UNAVAILABLE','Choose a time within this service’s booking schedule.');}
 }
 return{timezone:location.timezone,hours,observedAt:new Date(location.observed_at).toISOString()};
}
async function capturePlan(client,scope,body,{readyState,priceStatuses}={}){
 const state=readyState||await assertReady(client,scope);
 const executionMode=body.executionMode==null?'parallel':body.executionMode;
 if(body.selectionContractVersion!==4||!['parallel','sequential'].includes(executionMode)||body.bookingQuantity&&body.bookingQuantity!==1)
   fail('UNSUPPORTED_BOOKING_SELECTION','Choose parallel or back-to-back scheduling for resource bookings.',400);
 const {publicCatalogVersion,selections,captured}=await capturePricingSelection(client,scope,body,{readyState:state,priceStatuses});
 if(executionMode==='sequential')captured.items=captured.items.map(item=>({...item,bookingScheduleVersion:2}));
 const intervals=future.scheduledIntervals(captured.items,body.scheduledStartAt,executionMode);
 const intervalById=new Map(intervals.map(interval=>[interval.selectionId,interval]));
 captured.items=captured.items.map(item=>({...item,scheduledStartAt:intervalById.get(item.selectionId).startsAt.toISOString(),scheduledEndAt:intervalById.get(item.selectionId).endsAt.toISOString()}));
 const schedule=await assertSchedule(client,scope,captured.items,body.scheduledStartAt,{executionMode});
 const paymentRows=(await client.query('SELECT id::text,manual_payment_required FROM vendor_services WHERE tenant_id=$1 AND id=ANY($2::bigint[])',[scope.tenantId,[...new Set(captured.items.map(item=>item.serviceId))]])).rows;
 if(paymentRows.length!==new Set(captured.items.map(item=>item.serviceId)).size)fail('BOOKING_CATALOG_CHANGED','The selected services changed.');
 const paymentRequired=paymentRows.some(row=>row.manual_payment_required);
 const start=instant(body.scheduledStartAt),end=new Date(Math.max(...intervals.map(interval=>interval.endsAt.getTime())));
 return{contractVersion:4,paymentRequired,input:structuredClone(body.serviceSelections),internalSelections:selections,catalogVersion:publicCatalogVersion,captured,executionMode,
   scheduledStartAt:start.toISOString(),scheduledEndAt:end.toISOString(),...schedule};
}
async function capturePricingSelection(client,scope,body,{readyState,priceStatuses}={}){
 const state=readyState||await assertReady(client,scope);
 if(body.selectionContractVersion!==4||!['parallel','sequential'].includes(body.executionMode||'parallel')||body.bookingQuantity&&body.bookingQuantity!==1)
   fail('UNSUPPORTED_BOOKING_SELECTION','Review the selected services and duration counts.',400);
 if(Array.isArray(body.serviceSelections)&&body.serviceSelections.some(root=>!state.serviceIds.has(String(root?.serviceId))))
   fail('BOOKING_V4_NOT_ENABLED','This service is not ready for resource bookings.');
 const raw=state.raw;
 if(raw.workflow.mode!=='linear')fail('BOOKING_WORKFLOW_UNSUPPORTED','Scheduled resource bookings currently require one simultaneous service stage.');
 const publicCatalogVersion=pricedVersion(raw.catalogRevision,await pricingRows(client,scope));
 if(body.catalogVersion!==publicCatalogVersion)fail('BOOKING_CATALOG_CHANGED','The service settings changed. Review your choices.');
 const selections=normalizePublicSelections(body.serviceSelections,raw);
 priceAdmission.assertSelected(priceStatuses===undefined?await priceAdmission.statuses(client,scope,raw):priceStatuses,selections);
 const captured=await captureV4.capture(client,scope,selections,raw.catalogRevision,{bookingExecutionMode:body.executionMode||'parallel'});
 return{publicCatalogVersion,selections,captured};
}
const MAX_STORED_CENTS=2147483647;
function checkedAmount(unitCents,quantity,count){
 const amount=unitCents*quantity*count;
 if(!Number.isSafeInteger(amount)||amount<0||amount>MAX_STORED_CENTS)fail('BOOKING_PRICE_UNAVAILABLE','The booking price is unavailable. Review your choices.',409);
 return amount;
}
async function priceCapturedSelection(client,scope,captured){
 const ids=[...new Set(captured.serviceSelections.flatMap(root=>[root.serviceId,...root.resources.flatMap(resource=>resource.extras.map(extra=>extra.serviceId))]))];
 const rows=(await client.query(`SELECT s.id::text AS id,s.currency,
   COALESCE((to_jsonb(l)->>'price_amount_cents')::integer,(to_jsonb(s)->>'price_amount_cents')::integer) AS unit_cents,
   COALESCE(to_jsonb(s)->>'pricing_basis','flat_per_booking') AS pricing_basis
   FROM vendor_services s JOIN location_services l ON (l.service_id,l.tenant_id)=(s.id,s.tenant_id)
   WHERE s.tenant_id=$1 AND l.location_id=$2 AND s.id=ANY($3::bigint[]) AND s.is_active AND l.is_active`,
   [scope.tenantId,scope.locationId,ids])).rows;
 const rates=new Map(rows.map(row=>[String(row.id),row]));
 if(rates.size!==ids.length)fail('BOOKING_CATALOG_CHANGED','The selected service prices changed. Review your choices.');
 let currency=null,totalCents=0;
 const lines=captured.serviceSelections.map(root=>{
   const rate=rates.get(String(root.serviceId));
   const unitCents=Number(rate.unit_cents);
   if(!Number.isSafeInteger(unitCents)||unitCents<0||unitCents>MAX_STORED_CENTS||!rate.currency)fail('BOOKING_PRICE_UNAVAILABLE','The booking price is unavailable. Review your choices.');
   if(currency&&currency!==rate.currency)fail('BOOKING_PRICE_CURRENCY_MISMATCH','Selected services use different currencies. Review your choices.');
   currency=rate.currency;
   const resources=root.resources.map(resource=>({
     resourceSelectionId:resource.resourceSelectionId,resourceMemberName:resource.resourceMemberName||null,
     quantity:resource.quantity,durationCount:resource.durationCount,
     amountCents:rate.pricing_basis==='per_selected_resource_duration_unit'
       ?checkedAmount(unitCents,resource.quantity,resource.durationCount):0,
     extras:resource.extras.map(extra=>{
       const extraRate=rates.get(String(extra.serviceId)),extraUnitCents=Number(extraRate.unit_cents);
       if(extraRate.pricing_basis!=='per_selected_resource_duration_unit')fail('BOOKING_EXTRA_PRICE_UNSUPPORTED','An extra needs unit pricing before it can be booked.');
       if(!Number.isSafeInteger(extraUnitCents)||extraUnitCents<0||extraUnitCents>MAX_STORED_CENTS||extraRate.currency!==currency)
         fail('BOOKING_PRICE_UNAVAILABLE','The booking price is unavailable. Review your choices.');
       return{extraSelectionId:extra.extraSelectionId,serviceId:extra.serviceId,quantity:extra.quantity,durationCount:extra.durationCount,
         amountCents:checkedAmount(extraUnitCents,extra.quantity,extra.durationCount)};
     })
   }));
   const rootCents=rate.pricing_basis==='per_selected_resource_duration_unit'
     ?resources.reduce((sum,resource)=>sum+resource.amountCents,0):unitCents;
   const extraCents=resources.flatMap(resource=>resource.extras).reduce((sum,extra)=>sum+extra.amountCents,0);
   const amountCents=rootCents+extraCents;
   if(!Number.isSafeInteger(amountCents)||amountCents>MAX_STORED_CENTS)fail('BOOKING_PRICE_UNAVAILABLE','The booking price is unavailable. Review your choices.');
   totalCents+=amountCents;
   if(!Number.isSafeInteger(totalCents)||totalCents>MAX_STORED_CENTS)fail('BOOKING_PRICE_UNAVAILABLE','The booking price is unavailable. Review your choices.');
   return{serviceId:String(root.serviceId),pricingBasis:rate.pricing_basis,unitPriceAmountCents:unitCents,amountCents,resources};
 });
 return{contractVersion:4,catalogVersion:captured.catalogRevision,currency,totalCents,lines};
}
async function quote(client,scope,body){
 const selection=await capturePricingSelection(client,scope,body);
 const priced=await priceCapturedSelection(client,scope,selection.captured);
 const currentRevision=pricedVersion((await captureV4.readCatalog(client,scope)).catalogRevision,await pricingRows(client,scope));
 if(currentRevision!==selection.publicCatalogVersion)fail('BOOKING_CATALOG_CHANGED','The service prices changed. Review your choices.');
 return{...priced,catalogVersion:selection.publicCatalogVersion};
}
async function current(client,booking,{lock=false}={}){
 if(booking.selectionContractVersion!==4)return null;
 const row=(await client.query(`SELECT snapshot,revision::text FROM booking_v4_selection_versions WHERE booking_id=$1 AND revision=$2 AND tenant_id=$3 AND location_id=$4${lock?' FOR SHARE':''}`,
 [booking._id,booking.selectionRevision,booking.tenantId,booking.locationId])).rows[0];
 if(!row)fail('BOOKING_CAPTURE_MISSING','This booking needs resource reconciliation before continuing.');return row;
}
async function persist(client,booking,inputSnapshot,actorUserId,revision='1'){
 const snapshot=structuredClone(inputSnapshot);
 const workflow=await require('./queueSelectionCapture').readEffectiveWorkflow(client,scopeOf(booking),{initialize:true});
 if(workflow.configurationRevision!==snapshot.captured.workflow.configurationRevision)fail('BOOKING_CATALOG_CHANGED','The service workflow changed. Review your choices.');
 for(const item of snapshot.captured.items){const root=snapshot.captured.serviceSelections.find(root=>root.serviceSelectionId===item.serviceSelectionId);const bookingItem=booking.bundleItems?.find(child=>child.serviceId===root.serviceId);
   if(!bookingItem)fail('BOOKING_CAPTURE_MISSING','The booking service lineage needs reconciliation.');
   item.bookingId=String(booking._id);item.bookingItemId=String(bookingItem.id);item.bookingSelectionRevision=String(revision);}
 await client.query(`INSERT INTO booking_v4_selection_versions(booking_id,revision,tenant_id,location_id,scheduled_start_at,scheduled_end_at,snapshot,actor_user_id)
 VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,[booking._id,revision,booking.tenantId,booking.locationId,snapshot.scheduledStartAt,snapshot.scheduledEndAt,JSON.stringify(snapshot),actorUserId]);
 for(const item of snapshot.captured.items)await client.query(`INSERT INTO booking_v4_selection_leaves(booking_id,selection_revision,selection_id,tenant_id,location_id,service_id,pool_id,resource_member_id,resource_member_revision,units,duration_minutes,starts_at,ends_at,snapshot)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,[booking._id,revision,item.selectionId,booking.tenantId,booking.locationId,item.serviceId,item.resource.poolId,item.resourceMemberId||null,item.resourceMemberRevision||null,item.resource.totalUnits,item.durationMinutes,item.scheduledStartAt||snapshot.scheduledStartAt,item.scheduledEndAt||new Date(instant(snapshot.scheduledStartAt).getTime()+item.durationMinutes*60000),JSON.stringify(item)]);
 await client.query('UPDATE bookings SET selection_contract_version=4,selection_revision=$2,selection_payment_required=$3 WHERE id=$1',[booking._id,revision,Boolean(snapshot.paymentRequired)]);
}
async function assertFrozenResources(client,booking,snapshot,{allowInactiveLocationService=false}={}){
 const scope=scopeOf(booking);
 for(const item of snapshot.captured.items){
   const row=(await client.query(`SELECT s.is_active AS service_active,l.is_active AS offered,p.capacity,p.tracking_enabled,p.archived_at,
      m.is_active AS member_active,m.archived_at AS member_archived FROM vendor_services s
      JOIN location_services l ON(l.service_id,l.tenant_id)=(s.id,s.tenant_id)
      JOIN location_resource_pools p ON(p.tenant_id,p.location_id)=(l.tenant_id,l.location_id) AND p.id=$4
      LEFT JOIN resource_pool_members m ON(m.tenant_id,m.location_id,m.pool_id)=(p.tenant_id,p.location_id,p.id) AND m.id=$5
      WHERE s.tenant_id=$1 AND l.location_id=$2 AND s.id=$3`,[scope.tenantId,scope.locationId,item.serviceId,item.resource.poolId,item.resourceMemberId||null])).rows[0];
   if(!row?.service_active||(!row.offered&&!allowInactiveLocationService)||!row.tracking_enabled||row.archived_at||item.resource.totalUnits>row.capacity
     ||item.resourceMemberId&&(!row.member_active||row.member_archived))fail('BOOKING_RESOURCE_NEEDS_REVIEW','A booked resource is no longer enabled. Please reschedule or cancel this booking.');
 }
}
async function assertCurrentProtection(client,booking){
 const record=await current(client,booking,{lock:true});if(!record)return;
 await assertFrozenResources(client,booking,record.snapshot,{allowInactiveLocationService:['confirmed','rescheduled'].includes(booking.status)});
 if(!['confirmed','rescheduled'].includes(booking.status))return;
 const rows=(await client.query('SELECT selection_id,state FROM booking_v4_reservations WHERE booking_id=$1 AND selection_revision=$2 ORDER BY selection_id FOR UPDATE',[booking._id,record.revision])).rows;
 if(rows.length!==record.snapshot.captured.items.length||rows.some(row=>!['protected','converted','released'].includes(row.state)||!record.snapshot.captured.items.some(item=>item.selectionId===row.selection_id)))
   fail('BOOKING_RESERVATION_INCONSISTENT','The booking reservation needs staff review.');
 const released=rows.filter(row=>row.state==='released');
 if(released.length){
   // A completed or interrupted child can release its original booking hold.
   // Keep rejecting a released hold that has no matching service outcome.
   if(!booking.queueTicketId)fail('BOOKING_RESERVATION_INCONSISTENT','The booking reservation needs staff review.');
   const resolved=(await client.query(`SELECT DISTINCT c.selection_id FROM queue_child_attempts c
     JOIN resource_allocations a ON a.child_attempt_id=c.id AND a.tenant_id=c.tenant_id AND a.location_id=c.location_id
     WHERE c.ticket_id=$1 AND c.tenant_id=$2 AND c.location_id=$3
       AND c.selection_id=ANY($4::text[]) AND c.state IN('completed','interrupted')
       AND c.ended_at IS NOT NULL AND a.released_at IS NOT NULL`,
     [booking.queueTicketId,booking.tenantId,booking.locationId,released.map(row=>row.selection_id)])).rows;
   if(resolved.length!==released.length)fail('BOOKING_RESERVATION_INCONSISTENT','The booking reservation needs staff review.');
 }
 return record;
}
function assertPaymentVerified(booking){
 if(booking.selectionContractVersion===4&&booking.serviceManualPaymentRequired&&!(booking.paymentStatus==='paid'&&booking.paymentVerifiedAt))
   fail('BOOKING_PAYMENT_VERIFICATION_REQUIRED','Staff must verify the required payment proof before confirming or starting this booking.');
}
async function confirm(client,booking){
 assertPaymentVerified(booking);
 const record=await current(client,booking,{lock:true});if(!record)return;
 const snapshot=record.snapshot,scope=scopeOf(booking);
 await assertFrozenResources(client,booking,snapshot);
 await assertSchedule(client,scope,snapshot.captured.items,snapshot.scheduledStartAt,{executionMode:snapshot.executionMode||'parallel'});
 const existing=(await client.query('SELECT selection_id,state FROM booking_v4_reservations WHERE booking_id=$1 AND selection_revision=$2 ORDER BY selection_id FOR UPDATE',[booking._id,record.revision])).rows;
 if(existing.length){if(existing.length!==snapshot.captured.items.length||existing.some(row=>row.state!=='protected'||!snapshot.captured.items.some(item=>item.selectionId===row.selection_id)))fail('BOOKING_RESERVATION_INCONSISTENT','This booking needs resource reconciliation.');return;}
 await future.assertFutureAdmission(client,scope,snapshot.captured.items,snapshot.scheduledStartAt,{executionMode:snapshot.executionMode||'parallel'});
 for(const item of snapshot.captured.items)await client.query(`INSERT INTO booking_v4_reservations(booking_id,selection_revision,selection_id,tenant_id,location_id,pool_id,resource_member_id,units,starts_at,ends_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[booking._id,record.revision,item.selectionId,scope.tenantId,scope.locationId,item.resource.poolId,item.resourceMemberId||null,item.resource.totalUnits,
 item.scheduledStartAt||snapshot.scheduledStartAt,item.scheduledEndAt||new Date(instant(snapshot.scheduledStartAt).getTime()+item.durationMinutes*60000)]);
}
async function cancel(client,booking,reason){
 const record=await current(client,booking,{lock:true});if(!record)return;
 const live=(await client.query('SELECT state FROM booking_v4_reservations WHERE booking_id=$1 AND selection_revision=$2 FOR UPDATE',[booking._id,record.revision])).rows;
 if(live.some(row=>row.state==='converted'))fail('BOOKING_ALREADY_STARTED','Resolve this booking through its service request.');
 await client.query("UPDATE booking_v4_reservations SET state='released',released_reason=$3,resolved_at=clock_timestamp() WHERE booking_id=$1 AND selection_revision=$2 AND state='protected'",[booking._id,record.revision,reason]);
}
async function linkedBooking(client,scope,ticketId){
 const row=(await client.query(`SELECT b.id::text FROM bookings b JOIN ticket_service_plans p
   ON(p.booking_id,p.tenant_id,p.location_id)=(b.id,b.tenant_id,b.location_id)
   WHERE p.tenant_id=$1 AND p.location_id=$2 AND p.ticket_id=$3 AND p.source='booking' AND p.contract_version=4
     AND b.queue_ticket_id=p.ticket_id AND b.selection_contract_version=4`,[scope.tenantId,scope.locationId,ticketId])).rows[0];
 return row?require('../repositories/bookings').findBookingByIdForUpdate(row.id,{client}):null;
}
async function assertLinkedAdmission(client,scope,ticketId,{required=false}={}){
 const booking=await linkedBooking(client,scope,ticketId);
 if(!booking){if(required)fail('BOOKING_CAPTURE_MISSING','The linked booking needs staff review.');return null;}
 if(!['confirmed','rescheduled'].includes(booking.status))fail('BOOKING_NOT_ACTIVE','This booking is no longer available for service.');
 const record=await assertCurrentProtection(client,booking);
 const observed=(await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
 if(instant(record.snapshot.scheduledStartAt).getTime()!==new Date(booking.scheduledStartAt).getTime())fail('BOOKING_RESERVATION_INCONSISTENT','The booking schedule needs staff review.');
 if(!bookingArrivalReady(booking,observed))fail('BOOKING_NOT_STARTED','This booking can be called after the customer checks in within the arrival window.');
 assertPaymentVerified(booking);
 await assertSchedule(client,scope,record.snapshot.captured.items,record.snapshot.scheduledStartAt,{allowPast:true,executionMode:record.snapshot.executionMode||'parallel'});
 return{booking,record};
}
async function convertChild(client,scope,ticketId,selectionId,allocationId){
 const booking=await linkedBooking(client,scope,ticketId);if(!booking)return;
 const result=await client.query(`UPDATE booking_v4_reservations r SET state='converted' FROM resource_allocations a
   JOIN queue_selection_definitions d ON(d.ticket_id,d.plan_revision,d.selection_id)=(a.ticket_id,a.child_plan_revision,a.line_id)
   WHERE r.booking_id=$1 AND r.selection_revision=$2 AND r.selection_id=$3 AND r.state='protected'
     AND r.tenant_id=$4 AND r.location_id=$5 AND a.id=$6 AND a.ticket_id=$7
     AND a.tenant_id=r.tenant_id AND a.location_id=r.location_id AND a.pool_id=r.pool_id AND a.units=r.units
     AND a.resource_member_id IS NOT DISTINCT FROM r.resource_member_id AND a.released_at IS NULL
     AND d.snapshot->>'bookingId'=r.booking_id::text AND d.snapshot->>'bookingSelectionRevision'=r.selection_revision::text`,
   [booking._id,booking.selectionRevision,selectionId,scope.tenantId,scope.locationId,allocationId,ticketId]);
 if(result.rowCount===0){const prior=(await client.query('SELECT state FROM booking_v4_reservations WHERE booking_id=$1 AND selection_revision=$2 AND selection_id=$3',[booking._id,booking.selectionRevision,selectionId])).rows[0];
   if(!prior||!['converted','released'].includes(prior.state))fail('BOOKING_RESERVATION_INCONSISTENT','The booking protection could not be transferred safely.');}
}
async function resolveChild(client,scope,ticketId,selectionId,outcome){
 const booking=await linkedBooking(client,scope,ticketId);if(!booking)return;
 await client.query(`UPDATE booking_v4_reservations SET state='released',released_reason=$4,resolved_at=clock_timestamp()
   WHERE booking_id=$1 AND selection_revision=$2 AND selection_id=$3 AND state='converted'`,[booking._id,booking.selectionRevision,selectionId,outcome]);
}
async function resolveUnstartedTicket(client,scope,ticketId,reason){
 const booking=await linkedBooking(client,scope,ticketId);if(!booking)return;
 const active=(await client.query('SELECT id FROM resource_allocations WHERE tenant_id=$1 AND location_id=$2 AND ticket_id=$3 AND released_at IS NULL LIMIT 1',[scope.tenantId,scope.locationId,ticketId])).rows;
 if(active.length)fail('BOOKING_ALREADY_STARTED','Record an explicit service outcome before resolving this booking.');
 await client.query("UPDATE booking_v4_reservations SET state='released',released_reason=$3,resolved_at=clock_timestamp() WHERE booking_id=$1 AND selection_revision=$2 AND state='protected'",[booking._id,booking.selectionRevision,reason]);
}
async function completeLinkedBooking(client,scope,ticketId){
 const booking=await linkedBooking(client,scope,ticketId);if(!booking)return;
 const state=(await client.query(`SELECT t.status,count(c.id)::int AS total,count(c.id) FILTER(WHERE c.state='completed')::int AS completed
   FROM tickets t JOIN ticket_service_plans p ON(p.ticket_id,p.tenant_id,p.location_id)=(t.id,t.tenant_id,t.location_id)
   JOIN queue_child_attempts c ON(c.ticket_id,c.plan_revision)=(p.ticket_id,p.revision) AND c.is_current
   WHERE t.tenant_id=$1 AND t.location_id=$2 AND t.id=$3 GROUP BY t.status`,[scope.tenantId,scope.locationId,ticketId])).rows[0];
 if(state?.status==='served'&&state.total>0&&state.total===state.completed){
   await client.query("UPDATE bookings SET status='completed',fulfillment_outcome_reason='booked_service_completed',fulfillment_resolved_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1",[booking._id]);
   await client.query("UPDATE booking_v4_reservations SET state='released',released_reason='completed',resolved_at=clock_timestamp() WHERE booking_id=$1 AND selection_revision=$2 AND state IN('protected','converted')",[booking._id,booking.selectionRevision]);
 }
}
// Staff-only resolution runs inside the caller's location lock and permission-checked transaction.
async function detachUnstartedForStaffResolution(client,ledger,booking,reason){
 if(booking.selectionContractVersion!==4||!booking.queueTicketId)return booking;
 const scope=scopeOf(booking),ticket=(await client.query('SELECT id,status,service_started_at FROM tickets WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',[scope.tenantId,scope.locationId,booking.queueTicketId])).rows[0];
 if(!ticket||ticket.service_started_at)fail('BOOKING_ALREADY_STARTED','Record the service outcome before changing this booking.');
 const active=(await client.query('SELECT id FROM resource_allocations WHERE tenant_id=$1 AND location_id=$2 AND ticket_id=$3 AND released_at IS NULL LIMIT 1',[scope.tenantId,scope.locationId,booking.queueTicketId])).rows;
 if(active.length)fail('BOOKING_ALREADY_STARTED','Complete or interrupt the active service before resolving this booking.');
 await require('./ticketResourceOutcomeService').cancelTicketReservations(client,ledger,{tenantId:scope.tenantId,locationId:scope.locationId,_id:booking.queueTicketId},reason);
 await client.query("UPDATE tickets SET status='cancelled',status_reason=$4,terminal_at=clock_timestamp(),current_queue_day_id=NULL,updated_at=clock_timestamp() WHERE tenant_id=$1 AND location_id=$2 AND id=$3",[scope.tenantId,scope.locationId,booking.queueTicketId,reason]);
 await client.query('UPDATE bookings SET queue_ticket_id=NULL,checked_in_at=NULL,updated_at=clock_timestamp() WHERE id=$1',[booking._id]);
 return{...booking,queueTicketId:null,checkedInAt:null};
}
async function reschedule(client,booking,scheduledStartAt,actorUserId){
 const record=await current(client,booking,{lock:true});if(!record)fail('BOOKING_CAPTURE_MISSING','The booking resource selections are missing.');
 const scope=scopeOf(booking),snapshot=structuredClone(record.snapshot),start=instant(scheduledStartAt);
 await assertFrozenResources(client,booking,snapshot);
 const executionMode=snapshot.executionMode||'parallel';
 const intervals=future.scheduledIntervals(snapshot.captured.items,start.toISOString(),executionMode),intervalById=new Map(intervals.map(interval=>[interval.selectionId,interval]));
 snapshot.captured.items=snapshot.captured.items.map(item=>({...item,scheduledStartAt:intervalById.get(item.selectionId).startsAt.toISOString(),scheduledEndAt:intervalById.get(item.selectionId).endsAt.toISOString()}));
 const schedule=await assertSchedule(client,scope,snapshot.captured.items,start.toISOString(),{executionMode});
 const wasConfirmed=['confirmed','rescheduled'].includes(booking.status);
 if(wasConfirmed)await future.assertFutureAdmission(client,scope,snapshot.captured.items,start,{executionMode,excludeBookingId:booking._id,excludeSelectionRevision:record.revision});
 const end=new Date(Math.max(...intervals.map(interval=>interval.endsAt.getTime())));
 Object.assign(snapshot,{scheduledStartAt:start.toISOString(),scheduledEndAt:end.toISOString(),...schedule});
 await cancel(client,booking,'staff_rescheduled');
 const revision=String(BigInt(record.revision)+1n);
 await persist(client,booking,snapshot,actorUserId,revision);
 const repository=require('../repositories/bookings');
 if(booking.bundleItems?.length)await repository.updateBookingBundleItemIntervals(booking._id,{tenantId:booking.tenantId,locationId:booking.locationId,
   items:booking.bundleItems.map(item=>{const root=snapshot.captured.serviceSelections.find(root=>root.serviceId===item.serviceId),leaves=snapshot.captured.items.filter(leaf=>leaf.serviceSelectionId===root.serviceSelectionId&&leaf.selectionKind==='resource');
     const starts=leaves.map(leaf=>new Date(leaf.scheduledStartAt).getTime()),ends=leaves.map(leaf=>new Date(leaf.scheduledEndAt).getTime());
     return{id:item.id,startsAt:new Date(Math.min(...starts)).toISOString(),endsAt:new Date(Math.max(...ends)).toISOString()};})},{client});
 const updated=await repository.updateBooking(booking._id,{scheduledStartAt:start.toISOString(),scheduledEndAt:end.toISOString(),status:wasConfirmed?'rescheduled':'pending'},{client,requireUnarrived:true});
 if(wasConfirmed)await confirm(client,updated);
 return updated;
}
function canonical(value){if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort((a,b)=>a<b?-1:a>b?1:0).map(key=>[key,canonical(value[key])]));return value;}
function commandHash(action,body){return createHash('sha256').update(JSON.stringify(canonical({action,body}))).digest('hex');}
function commandKey(value){if(typeof value!=='string'||!/^[-A-Za-z0-9_:]{1,120}$/u.test(value))fail('BOOKING_REQUEST_KEY_REQUIRED','Refresh this booking form before trying again.',400);return value;}
async function readReceipt(client,scope,actorUserId,operationKey,hash){
 const row=(await client.query('SELECT payload_hash,result FROM booking_v4_command_receipts WHERE tenant_id=$1 AND location_id=$2 AND actor_user_id=$3 AND operation_key=$4',[scope.tenantId,scope.locationId,actorUserId,commandKey(operationKey)])).rows[0];
 if(row&&row.payload_hash!==hash)fail('IDEMPOTENCY_CONFLICT','This action was already used for different booking details.');return row?.result||null;
}
async function writeReceipt(client,scope,actorUserId,operationKey,hash,result){
 await client.query('INSERT INTO booking_v4_command_receipts(tenant_id,location_id,actor_user_id,operation_key,payload_hash,result) VALUES($1,$2,$3,$4,$5,$6::jsonb)',[scope.tenantId,scope.locationId,actorUserId,commandKey(operationKey),hash,JSON.stringify(result)]);
}
function display(snapshot){
 const start=new Date(snapshot.scheduledStartAt);
 const interval=minutes=>({scheduledStartAt:start.toISOString(),scheduledEndAt:new Date(start.getTime()+minutes*60000).toISOString()});
 const bySelection=new Map((snapshot.captured.items||[]).map(item=>[item.selectionId,item]));
 const pinned=(id,minutes)=>{const item=bySelection.get(id);return item?.scheduledStartAt&&item?.scheduledEndAt?
  {scheduledStartAt:item.scheduledStartAt,scheduledEndAt:item.scheduledEndAt}:interval(minutes);};
 return{contractVersion:4,executionMode:snapshot.executionMode||'parallel',scheduledStartAt:snapshot.scheduledStartAt,scheduledEndAt:snapshot.scheduledEndAt,
  priceQuote:snapshot.priceQuote||null,
  services:snapshot.captured.serviceSelections.map(service=>({name:service.serviceName,resources:service.resources.map(resource=>({
   name:resource.resourceMemberName||service.serviceName,quantity:resource.quantity,durationCount:resource.durationCount,durationMinutes:resource.durationMinutes,
   ...pinned(resource.resourceSelectionId,resource.durationMinutes),
   extras:resource.extras.map(extra=>({name:extra.serviceName,quantity:extra.quantity,durationCount:extra.durationCount,durationMinutes:extra.durationMinutes,...pinned(extra.extraSelectionId,extra.durationMinutes)}))
  }))}))};
}
module.exports={enabled,scopeAllowed,readiness,assertReady,assertEnabled,catalog,pricedVersion,configurationSummary,resolvePublicScope,slots,quote,priceCapturedSelection,publicDetails,capturePlan,current,persist,assertPaymentVerified,confirm,cancel,assertSchedule,display,normalizePublicSelections,sanitizePublicSelections,assertVerifiedSelections,assertFrozenResources,assertCurrentProtection,linkedBooking,assertLinkedAdmission,convertChild,resolveChild,resolveUnstartedTicket,completeLinkedBooking,detachUnstartedForStaffResolution,reschedule,commandHash,commandKey,readReceipt,writeReceipt};

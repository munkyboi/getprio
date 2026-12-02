import type { ReactNode } from "react";
import type {BookingCatalogV4,BookingCatalogServiceV4,BookingServiceSelectionV4,BookingResourceLeafV4,BookingExtraLeafV4} from '@shared/bookingSelectionV4';
import {Alert,Checkbox,NumberInput,Stack,Text,MultiSelect} from '@mantine/core';
import '../booking-v4.css';
const key=()=>crypto.randomUUID();
function leaf(service:BookingCatalogServiceV4,memberId?:string):BookingResourceLeafV4{return{resourceSelectionId:key(),resourceMemberId:memberId||null,quantity:1,durationCount:service.duration.defaultCount,durationVersion:service.duration.version,extras:[]};}
export interface BookingSelectionPresentationModel {
 catalog:BookingCatalogV4;value:BookingServiceSelectionV4[];disabled:boolean;executionMode:'parallel'|'sequential';conflictingMemberIds:ReadonlySet<string>;
 isMemberOccupied:(serviceId:string,memberId:string)=>boolean;
 toggleService:(service:BookingCatalogServiceV4,checked:boolean)=>void;
 selectMembers:(service:BookingCatalogServiceV4,ids:string[])=>void;
 updateResource:(serviceId:string,resourceId:string,next:BookingResourceLeafV4)=>void;
 toggleExtra:(serviceId:string,resource:BookingResourceLeafV4,extra:BookingCatalogServiceV4,checked:boolean)=>void;
 updateExtra:(serviceId:string,resource:BookingResourceLeafV4,next:BookingExtraLeafV4)=>void;
}
export function isBookingNamedMemberOccupied(value:BookingServiceSelectionV4[],executionMode:'parallel'|'sequential',serviceId:string,memberId:string):boolean {
 return value.some(root=>(executionMode==='parallel'||root.serviceId===serviceId)&&root.resources.some(resource=>
  resource.resourceMemberId===memberId||resource.extras.some(extra=>extra.resourceMemberIds?.includes(memberId))));
}
function selectedNamedMembers(catalog:BookingCatalogV4,service:BookingCatalogServiceV4,resource:BookingResourceLeafV4):Array<{id:string;name:string}> {
 const members:Array<{id:string;name:string}>=[];
 if(resource.resourceMemberId)members.push({id:resource.resourceMemberId,name:service.resources.find(item=>item.id===resource.resourceMemberId)?.name||'Selected option'});
 for(const extra of resource.extras){
  const extraService=catalog.services.find(item=>item.id===extra.serviceId);
  for(const id of extra.resourceMemberIds||[])members.push({id,name:extraService?.resources.find(item=>item.id===id)?.name||'Selected option'});
 }
 return members;
}
export function findBookingNamedMemberConflict(catalog:BookingCatalogV4|null,value:BookingServiceSelectionV4[],executionMode:'parallel'|'sequential'):{
 memberId:string;memberName:string;serviceName:string;otherServiceName:string;sameService:boolean;
}|null {
 if(!catalog)return null;
 const shared=new Map<string,{serviceId:string;serviceName:string;memberName:string}>();
 for(const root of value){
  const service=catalog.services.find(item=>item.id===root.serviceId);
  if(!service)continue;
  const seen=executionMode==='parallel'?shared:new Map<string,{serviceId:string;serviceName:string;memberName:string}>();
  for(const resource of root.resources){
   for(const member of selectedNamedMembers(catalog,service,resource)){
    const previous=seen.get(member.id);
    if(previous)return {memberId:member.id,memberName:member.name,serviceName:previous.serviceName,otherServiceName:service.name,sameService:previous.serviceId===root.serviceId};
    seen.set(member.id,{serviceId:root.serviceId,serviceName:service.name,memberName:member.name});
   }
  }
 }
 return null;
}
export default function BookingSelectionEditorV4({catalog,value,onChange,executionMode,disabled=false,renderPresentation}:{catalog:BookingCatalogV4;value:BookingServiceSelectionV4[];onChange:(next:BookingServiceSelectionV4[])=>void;executionMode:'parallel'|'sequential';disabled?:boolean;renderPresentation?:(model:BookingSelectionPresentationModel)=>ReactNode}){
 const services=new Map(catalog.services.map(service=>[service.id,service]));
 const emit=(next:BookingServiceSelectionV4[])=>{
  if(executionMode!=='parallel'){onChange(next);return;}
  const synchronized=next.map(root=>{
   const previous=value.find(item=>item.serviceId===root.serviceId);
   if(!previous)return root;
   const changedResource=root.resources.find(resource=>{
    const before=previous.resources.find(item=>item.resourceSelectionId===resource.resourceSelectionId);
    return before&&before.durationCount!==resource.durationCount;
   });
   const addedResource=root.resources.some(resource=>!previous.resources.some(item=>item.resourceSelectionId===resource.resourceSelectionId));
   const countToShare=changedResource?.durationCount??(addedResource?previous.resources[0]?.durationCount:undefined);
   return countToShare===undefined?root:{...root,resources:root.resources.map(resource=>({...resource,durationCount:countToShare}))};
  });
  onChange(synchronized);
 };
 const changeRoot=(id:string,resources:BookingResourceLeafV4[])=>emit(value.map(root=>root.serviceId===id?{...root,resources}:root));
 const isMemberOccupied=(serviceId:string,memberId:string)=>isBookingNamedMemberOccupied(value,executionMode,serviceId,memberId);
 // Shared command closures power both presentations; identity/version transforms stay here.
 const toggleService=(service:BookingCatalogServiceV4,checked:boolean)=>emit(checked?[...value,{serviceSelectionId:key(),serviceId:service.id,resources:service.assignment==='named'?[]:[leaf(service)]}]:value.filter(item=>item.serviceId!==service.id));
 const selectMembers=(service:BookingCatalogServiceV4,ids:string[])=>{const root=value.find(root=>root.serviceId===service.id)!;changeRoot(service.id,ids.filter(id=>root.resources.some(item=>item.resourceMemberId===id)||!isMemberOccupied(service.id,id)).map(id=>root.resources.find(item=>item.resourceMemberId===id)||leaf(service,id)));};
 const updateResource=(serviceId:string,resourceId:string,next:BookingResourceLeafV4)=>{const root=value.find(root=>root.serviceId===serviceId)!;changeRoot(serviceId,root.resources.map(item=>item.resourceSelectionId===resourceId?next:item));};
 const toggleExtra=(serviceId:string,resource:BookingResourceLeafV4,extra:BookingCatalogServiceV4,checked:boolean)=>updateResource(serviceId,resource.resourceSelectionId,{...resource,extras:checked?[...resource.extras,{extraSelectionId:key(),serviceId:extra.id,quantity:1,durationCount:extra.duration.defaultCount,durationVersion:extra.duration.version,...(extra.assignment==='named'?{resourceMemberIds:[]}: {})}]:resource.extras.filter(item=>item.serviceId!==extra.id)});
 const updateExtra=(serviceId:string,resource:BookingResourceLeafV4,next:BookingExtraLeafV4)=>{
  const previous=resource.extras.find(item=>item.serviceId===next.serviceId);
  const ids=next.resourceMemberIds?.filter(id=>previous?.resourceMemberIds?.includes(id)||!isMemberOccupied(serviceId,id));
  const safeNext=ids?{...next,resourceMemberIds:ids,quantity:ids.length}:next;
  updateResource(serviceId,resource.resourceSelectionId,{...resource,extras:resource.extras.map(item=>item.serviceId===safeNext.serviceId?safeNext:item)});
 };
 const conflict=findBookingNamedMemberConflict(catalog,value,executionMode);
 if(renderPresentation)return renderPresentation({catalog,value,disabled,executionMode,conflictingMemberIds:new Set(conflict?[conflict.memberId]:[]),isMemberOccupied,toggleService,selectMembers,updateResource,toggleExtra,updateExtra});
 const occupiedReason=executionMode==='parallel'?'Already selected for a simultaneous service':'Already selected in this service';
 const number=(service:BookingCatalogServiceV4,current:number,change:(n:number)=>void,label='Duration count')=><NumberInput label={label} min={service.duration.minCount} max={service.duration.maxCount} step={service.duration.stepCount} value={current} disabled={disabled} allowDecimal={false} onChange={v=>typeof v==='number'&&change(v)} description={`${service.duration.baseMinutes} minutes per count`}/>;
 return <Stack className="booking-selection-v4" gap="md">{catalog.reasonCode==='BOOKING_WORKFLOW_UNSUPPORTED'?<Alert color="yellow">These services need a supported booking workflow. Please contact the vendor to arrange your visit.</Alert>:null}{catalog.blockedServices?.map(service=><Alert key={service.id} color="yellow">{service.name} needs resource and duration setup. Please contact the vendor.</Alert>)}<Text size="sm">Your resources are reserved when the vendor confirms your booking. The time list updates as you change your choices.</Text>{catalog.services.map(service=>{
 const root=value.find(root=>root.serviceId===service.id);
 const update=(resource:BookingResourceLeafV4,next:BookingResourceLeafV4)=>changeRoot(service.id,root!.resources.map(item=>item.resourceSelectionId===resource.resourceSelectionId?next:item));
 return <fieldset key={service.id}><legend><Checkbox label={service.name} checked={Boolean(root)} disabled={disabled||!service.resourceReady} onChange={e=>emit(e.currentTarget.checked?[...value,{serviceSelectionId:key(),serviceId:service.id,resources:service.assignment==='named'?[]:[leaf(service)]}]:value.filter(item=>item.serviceId!==service.id))}/></legend>
 {!service.resourceReady?<Text c="dimmed" size="sm">This service needs resource setup. Please contact the vendor.</Text>:null}
 {root&&service.assignment==='named'?<MultiSelect label="Choose resources" data={service.resources.filter(member=>member.enabled).map(member=>{const occupied=!root.resources.some(item=>item.resourceMemberId===member.id)&&isMemberOccupied(service.id,member.id);return{value:member.id,label:occupied?`${member.name} · ${occupiedReason}`:member.name,disabled:occupied};})} disabled={disabled} value={root.resources.map(item=>item.resourceMemberId!)} onChange={ids=>selectMembers(service,ids)}/>:null}
 {root?.resources.map(resource=><Stack key={resource.resourceSelectionId} gap="xs" className="booking-selection-v4__resource"><Text fw={600}>{service.resources.find(item=>item.id===resource.resourceMemberId)?.name||service.name}</Text>
 {service.assignment==='automatic'?<NumberInput label="Quantity" min={1} max={service.quantityMax} value={resource.quantity} disabled={disabled} allowDecimal={false} onChange={n=>typeof n==='number'&&update(resource,{...resource,quantity:n})}/>:null}
 {number(service,resource.durationCount,n=>update(resource,{...resource,durationCount:n}))}
 {service.extras.map(option=>{const extra=services.get(option.serviceId);if(!extra)return <Alert key={option.serviceId} color="yellow">An extra needs vendor setup.</Alert>;const selected=resource.extras.find(item=>item.serviceId===extra.id);
 const changeExtra=(next:BookingExtraLeafV4)=>updateExtra(service.id,resource,next);
 return <Stack key={extra.id} gap={4}><Checkbox label={`${extra.name}${option.required?' (required)':''}`} checked={Boolean(selected)} disabled={disabled||!extra.resourceReady} onChange={e=>update(resource,{...resource,extras:e.currentTarget.checked?[...resource.extras,{extraSelectionId:key(),serviceId:extra.id,quantity:1,durationCount:extra.duration.defaultCount,durationVersion:extra.duration.version,...(extra.assignment==='named'?{resourceMemberIds:[]}: {})}]:resource.extras.filter(item=>item.serviceId!==extra.id)})}/>
 {selected?<>{extra.assignment==='named'?<MultiSelect label={`${extra.name} resources`} data={extra.resources.filter(m=>m.enabled).map(m=>{const occupied=!(selected.resourceMemberIds||[]).includes(m.id)&&isMemberOccupied(service.id,m.id);return{value:m.id,label:occupied?`${m.name} · ${occupiedReason}`:m.name,disabled:occupied};})} value={selected.resourceMemberIds||[]} disabled={disabled} onChange={ids=>changeExtra({...selected,quantity:ids.length,resourceMemberIds:ids})}/>:<NumberInput label={`${extra.name} quantity`} min={1} max={extra.quantityMax} value={selected.quantity} disabled={disabled} allowDecimal={false} onChange={n=>typeof n==='number'&&changeExtra({...selected,quantity:n})}/>}{number(extra,selected.durationCount,n=>changeExtra({...selected,durationCount:n}),`${extra.name} duration count`)}</>:null}</Stack>;})}</Stack>)}
 </fieldset>;})}<Text size="sm" c="dimmed">Amount confirmed by vendor. Required payment proof is still checked before confirmation.</Text></Stack>;
}

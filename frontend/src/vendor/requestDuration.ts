import { namedExtraExecutions } from './namedExtraExecutions';
import type { QueueChildExecutionV3, QueuePublishedSelectionPlanV3 } from '../../../shared/queueSelectionPlanV3';
import type { QueuePublishedSelectionPlanV4 } from '../../../shared/queueSelectionPlanV4';
export type AllocationInterval=QueuePublishedSelectionPlanV3['allocationGroups'][number]['members'][number];
export function durationInterval(member:AllocationInterval,now:number){
 const start=Date.parse(member.startedAt),end=Date.parse(member.expectedEndAt),released=member.releasedAt?Date.parse(member.releasedAt):null;
 if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||(released===null&&!Number.isFinite(now))||(released!==null&&(!Number.isFinite(released)||released<start))||now<start&&released===null)return null;
 const elapsed=Math.max(0,(released??now)-start),planned=end-start;
 return {elapsed,planned,percent:Math.min(100,Math.max(0,elapsed/planned*100)),overdue:released===null&&now>end,finished:released!==null};
}
export function childIntervals(plan:Pick<QueuePublishedSelectionPlanV3,'allocationGroups'>,child:QueueChildExecutionV3|null){
 if(!child)return [];
 return plan.allocationGroups.filter(group=>group.id===child.allocationGroupId).flatMap(group=>group.members).filter(member=>member.childAttemptId===child.childAttemptId&&child.allocationMemberIds.includes(member.id));
}
export function durationLabel(milliseconds:number){const seconds=Math.floor(milliseconds/1000);const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60);return `${hours?`${hours}h `:''}${minutes}m ${seconds%60}s`;}

/** Planned work estimate, not a promise that later resources will be available. */
export function sequentialRequestProgress(plan:QueuePublishedSelectionPlanV3|QueuePublishedSelectionPlanV4,now:number):number|null{
 if(plan.contractVersion!==4||plan.executionMode!=='sequential'||!plan.sequentialGrouping||!Number.isFinite(now)||!plan.serviceSelections.length)return null;
 let total=0,done=0,phase:'completed'|'active'|'waiting'='completed';
 if(plan.serviceSelections.some(service=>!service.resources.length))return null;
 const groups=plan.serviceSelections.flatMap(service=>plan.sequentialGrouping==='service'?[service.resources]:service.resources.map(resource=>[resource]));
 for(const resources of groups){
  const durations=resources.map(resource=>resource.durationMinutes);
  if(durations.some(duration=>!Number.isFinite(duration)||duration<=0))return null;
  const planned=Math.max(...durations)*60000;total+=planned;
  const executions=resources.map(resource=>resource.execution);
  for(const resource of resources)for(const extra of resource.extras){
   const members=namedExtraExecutions(extra);
   if(!members.length||members.some(member=>member.execution&&(!member.execution.isCurrent||['interrupted','skipped','superseded'].includes(member.execution.state))))return null;
   if(resource.execution&&['in_service','completed'].includes(resource.execution.state)&&members.some(member=>!member.execution||!['in_service','completed'].includes(member.execution.state)))return null;
   if(resource.execution?.state==='completed'&&members.some(member=>member.execution?.state!=='completed'))return null;
  }
  if(executions.every(child=>child?.isCurrent&&child.state==='completed')){if(phase!=='completed')return null;done+=planned;continue;}
  if(executions.every(child=>!child||child.isCurrent&&['pending','waiting','protected'].includes(child.state))){phase='waiting';continue;}
  if(phase!=='completed')return null;
  if(executions.some(child=>!child||!child.isCurrent||!['in_service','completed'].includes(child.state)))return null;
  phase='active';
  const members=executions.flatMap(child=>childIntervals(plan,child));
  if(executions.some(child=>!child!.allocationMemberIds.length||childIntervals(plan,child).length!==new Set(child!.allocationMemberIds).size)||!members.length)return null;
  const starts=members.map(member=>Date.parse(member.startedAt));
  if(starts.some(start=>!Number.isFinite(start)||start>now))return null;
  if(resources.length>1&&new Set(starts).size!==1)return null;
  done+=Math.min(planned,Math.max(0,now-Math.min(...starts)));
 }
 const value=Math.min(100,Math.max(0,done/total*100));
 return plan.state==='served'?value:Math.min(99,value);
}
/** Counts are outcomes, never a percentage of parallel durations. */
export function requestOutcomeCounts(plan:Pick<QueuePublishedSelectionPlanV3,'allocationGroups'|'childAttempts'|'serviceSelections'>,now:number){
 const current=plan.childAttempts?.filter(child=>child.isCurrent)||plan.serviceSelections.flatMap(service=>service.resources.flatMap(resource=>[resource.execution,...resource.extras.flatMap(extra=>namedExtraExecutions(extra).map(member=>member.execution))])).filter((child):child is QueueChildExecutionV3=>Boolean(child));
 const unique=[...new Map(current.map(child=>[child.childAttemptId,child])).values()];
 return {total:unique.length,completed:unique.filter(child=>child.state==='completed').length,overdue:unique.filter(child=>child.isCurrent&&child.state==='in_service'&&childIntervals(plan,child).some(member=>durationInterval(member,now)?.overdue)).length};
}

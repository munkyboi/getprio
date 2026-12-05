import type { QueueDurationPolicyV4, QueueSelectionOptionsV4 } from "../../../shared/queueSelectionPlanV4";
import type { NamedQueueServiceDraft } from "./namedQueueSelectionDraft";
import { countPolicyIntersection, countPolicyIssue } from "./durationCountPolicy";

export function selectionDurationPolicy(row: NamedQueueServiceDraft, options: QueueSelectionOptionsV4): QueueDurationPolicyV4 | undefined {
  const choices = row.directResource ? options.services.flatMap(service=>service.extras).filter(extra=>extra.serviceId===row.serviceId).map(extra=>extra.durationPolicy) : options.services.filter(service=>service.id===row.serviceId).map(service=>service.durationPolicy);
  const unique = [...new Map(choices.filter(Boolean).map(policy=>[JSON.stringify(policy),policy])).values()];
  return unique.length === 1 ? unique[0] : undefined;
}

export function requestDurationFit(rows: NamedQueueServiceDraft[], options: QueueSelectionOptionsV4, requestStartedAt: number | undefined, monotonicNow: number, executionMode: "parallel" | "sequential" = "parallel") {
  const unknown = {state: "unknown" as const, message: "We couldn't check the opening hours. Refresh hours to try again."};
  const window = options.serviceHoursWindow;
  if (!window || window.provisional !== true || !Number.isFinite(Date.parse(window.observedAt)) || !window.timezone || !Number.isFinite(requestStartedAt) || !Number.isFinite(monotonicNow) || monotonicNow < requestStartedAt!) return unknown;
  if (window.status === "closed") return {state: "closed" as const, message: "We're closed right now. Save this request as a draft and come back during opening hours."};
  if (window.status !== "open" || !window.timezone || window.opensAt === null || window.closesAt === null || !Number.isSafeInteger(window.remainingWholeMinutes) || window.remainingWholeMinutes! < 0) return unknown;
  const observed = Date.parse(window.observedAt), opens = Date.parse(window.opensAt), closes = Date.parse(window.closesAt);
  if (![observed, opens, closes].every(Number.isFinite) || opens > observed || closes <= observed || Math.floor((closes-observed)/60000) !== window.remainingWholeMinutes) return unknown;
  const remainingMs = closes-observed-(monotonicNow-requestStartedAt!);
  if (remainingMs <= 0) return {state:"closed" as const,message:"We're closed right now. Save this request as a draft and come back during opening hours."};
  const remaining = Math.min(window.remainingWholeMinutes!, Math.max(0, Math.floor(remainingMs/60000)));
  const selected = rows.filter(row => row.courts.length);
  if (!selected.length) return unknown;
  const policies: QueueDurationPolicyV4[] = [];
  const roots: {id: string; base: number; duration: number}[] = [];
  const resources: {base: number; duration: number}[] = [];
  for (const row of selected) {
    const policy = selectionDurationPolicy(row, options);
    if (!policy) return unknown;
    policies.push(...row.courts.map(()=>policy));
    resources.push(...row.courts.map(resource=>({base: policy.baseMinutes, duration: countPolicyIssue(resource.durationCount || "",policy) ? NaN : Number(resource.durationCount)*policy.baseMinutes})));
    roots.push({id: row.serviceId, base: policy.baseMinutes, duration: Math.max(...row.courts.map(resource=>countPolicyIssue(resource.durationCount || "",policy) ? NaN : Number(resource.durationCount)*policy.baseMinutes))});
  }
  let base: number, duration: number;
  if (executionMode === "sequential") {
    if (options.workflow.mode !== "linear") return unknown;
    base = resources.reduce((sum, resource) => sum + resource.base, 0);
    duration = resources.reduce((sum, resource) => sum + resource.duration, 0);
  } else if (options.workflow.mode === "linear") {
    base = Math.max(...roots.map(root=>root.base)); duration = Math.max(...roots.map(root=>root.duration));
  } else if (options.workflow.mode === "multi_station") {
    const stages = options.workflow.stages;
    if (!stages.length || new Set(stages.map(stage=>stage.stageId)).size !== stages.length || roots.some(root=>stages.filter(stage=>stage.serviceIds.includes(root.id)).length!==1)) return unknown;
    base=0;duration=0;
    for (const stage of stages) {
      const members=roots.filter(root=>stage.serviceIds.includes(root.id));
      if(members.length){base+=Math.max(...members.map(root=>root.base));duration+=Math.max(...members.map(root=>root.duration));}
    }
  } else return unknown;
  if (!Number.isSafeInteger(base) || base<=0 || (Number.isFinite(duration) && !Number.isSafeInteger(duration))) return unknown;
  let closesLabel: string;
  try { closesLabel = new Intl.DateTimeFormat(undefined,{hour:"numeric",minute:"2-digit",timeZone:window.timezone}).format(new Date(closes)); } catch {return unknown;}
  // Sequential resources retain independent counts and policy bounds. A shared
  // intersection is only meaningful when all selections use the same count.
  if (executionMode === "sequential") {
    if (resources.some(resource => resource.base > remaining)) return {state:"no_fit" as const,message:"There isn't enough time for this request before closing. Save it as a draft or choose different resources.",closesLabel,remaining,remainingMs,policies};
    return {state:"open" as const,message:Number.isFinite(duration)&&duration<=remaining?undefined:Number.isFinite(duration)?"There isn't enough time before closing. Choose a shorter duration.":"Enter a valid duration to check whether this request fits before closing.",closesLabel,remaining,remainingMs,policies,countBounds:null,duration,maximumMinutes:remaining};
  }
  const adjustablePolicies = policies.filter(policy => policy.visible);
  if (!adjustablePolicies.length) return {state:"open" as const,message:Number.isFinite(duration)&&duration<=remaining?undefined:Number.isFinite(duration)?"There isn't enough time before closing. Choose a shorter duration.":"Enter a valid duration to check whether this request fits before closing.",closesLabel,remaining,remainingMs,policies,countBounds:null,duration,maximumMinutes:remaining};
  const allowed = countPolicyIntersection(adjustablePolicies);
  if (!allowed) return {state:"incompatible" as const,message:"These resources need different durations. Review your selections.",closesLabel,remaining,remainingMs,policies};
  // Parallel counts update only visible policies. Hidden fixed leaves keep their
  // own durations, which contribute to each workflow stage's longest work.
  const plannedAtCount = (count:number) => {
    const durations = selected.map(row => {
      const policy = selectionDurationPolicy(row, options)!;
      const minutes = policy.visible ? count * policy.baseMinutes : Math.max(...row.courts.map(resource => countPolicyIssue(resource.durationCount || "",policy) ? NaN : Number(resource.durationCount) * policy.baseMinutes));
      return { id:row.serviceId, minutes };
    });
    if (durations.some(item => !Number.isSafeInteger(item.minutes) || item.minutes <= 0)) return NaN;
    if (options.workflow.mode === "linear") return Math.max(...durations.map(item=>item.minutes));
    if (options.workflow.mode !== "multi_station") return NaN;
    return options.workflow.stages.reduce((total, stage)=>{
      const members=durations.filter(item=>stage.serviceIds.includes(item.id));
      return total + (members.length ? Math.max(...members.map(item=>item.minutes)) : 0);
    },0);
  };
  if (!Number.isFinite(plannedAtCount(allowed.min))) return {state:"open" as const,message:"Review each resource's duration before checking closing time.",closesLabel,remaining,remainingMs,policies,countBounds:null,duration,maximumMinutes:remaining};
  const maxIndex = Math.floor((allowed.max - allowed.min) / allowed.step);
  let lower=0, upper=maxIndex, best=-1;
  while (lower<=upper) {
    const middle=Math.floor((lower+upper)/2), candidate=allowed.min+middle*allowed.step;
    const minutes=plannedAtCount(candidate);
    if (Number.isSafeInteger(minutes) && minutes<=remaining) { best=middle; lower=middle+1; } else upper=middle-1;
  }
  if(best<0) return {state:"no_fit" as const,message:"There isn't enough time for this request before closing. Save it as a draft or choose different resources.",closesLabel,remaining,remainingMs,policies};
  const max=allowed.min+best*allowed.step;
  const countBounds={min:allowed.min,max,step:allowed.step,fixed:allowed.min===max};
  return {state:"open" as const,message:Number.isFinite(duration)&&duration<=remaining?undefined:Number.isFinite(duration)?"There isn't enough time before closing. Choose a shorter duration.":"Enter a valid duration to check whether this request fits before closing.",closesLabel,remaining,remainingMs,policies,countBounds,duration,maximumMinutes:plannedAtCount(max)};
}

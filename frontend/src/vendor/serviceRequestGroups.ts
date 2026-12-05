import type { QueueSelectionOptionsV4 } from "../../../shared/queueSelectionPlanV4";
import type { ResourceCatalogItem } from "./NamedQueuePlanDialog";

export type RequestServiceGroup = { key: string; name: string; items: ResourceCatalogItem[] };

/** Preserve the server-approved catalog while presenting its members under their service. */
export function serviceRequestGroups(items: ResourceCatalogItem[], options: QueueSelectionOptionsV4, poolId: string, search: string): RequestServiceGroup[] {
  const query = search.trim().toLowerCase();
  return items.reduce<RequestServiceGroup[]>((groups, item) => {
    const key = item.extraServiceId ? `extra:${item.parentServiceId}:${item.extraServiceId}` : `service:${item.serviceId}`;
    const parent = options.services.find(service => service.id === (item.parentServiceId || item.serviceId));
    const label = (item.extraServiceId ? parent?.extras.find(extra => extra.serviceId === item.extraServiceId)?.name : parent?.name) || item.name;
    if (poolId !== "all" && item.poolId !== poolId) return groups;
    if (query && !label.toLowerCase().includes(query) && !item.name.toLowerCase().includes(query)) return groups;
    const group = groups.find(candidate => candidate.key === key);
    if (group) group.items.push(item); else groups.push({ key, name: label, items: [item] });
    return groups;
  }, []);
}

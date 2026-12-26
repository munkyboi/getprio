import type { BookingCatalogV4, BookingServiceSelectionV4 } from '@shared/bookingSelectionV4';

export function isAmbiguousSubmissionStatus(status: number | null, code?: string): boolean {
  return status === null || status === 408 || status >= 500 || code === 'IDEMPOTENCY_CONFLICT';
}

export function completeSelection(catalog: BookingCatalogV4, selections: BookingServiceSelectionV4[], hasConflict: boolean) {
  if (!selections.length || hasConflict) return false;
  const validCount = (value: number, min: number, max: number, step = 1) => Number.isInteger(value) && value >= min && value <= max && (value - min) % step === 0;
  return selections.every(root => {
    const service = catalog.services.find(item => item.id === root.serviceId);
    return Boolean(service?.resourceReady && root.resources.length && root.resources.every(resource =>
      (service.assignment !== 'named' || service.resources.some(member => member.id === resource.resourceMemberId && member.enabled)) &&
      validCount(resource.quantity, 1, service.quantityMax) && validCount(resource.durationCount, service.duration.minCount, service.duration.maxCount, service.duration.stepCount) &&
      resource.extras.every(selected => {
        const details = catalog.services.find(item => item.id === selected.serviceId);
        return Boolean(details?.resourceReady && service.extras.some(option => option.serviceId === selected.serviceId) &&
          validCount(selected.quantity, 1, details.quantityMax) && validCount(selected.durationCount, details.duration.minCount, details.duration.maxCount, details.duration.stepCount) &&
          (details.assignment !== 'named' || (selected.resourceMemberIds?.length === selected.quantity &&
            new Set(selected.resourceMemberIds).size === selected.resourceMemberIds.length &&
            selected.resourceMemberIds.every(id => details.resources.some(member => member.id === id && member.enabled)))));
      }) &&
      service.extras.filter(extra => extra.required).every(extra => {
        const selected = resource.extras.find(item => item.serviceId === extra.serviceId);
        const details = catalog.services.find(item => item.id === extra.serviceId);
        return Boolean(selected && details?.resourceReady && (details.assignment !== 'named' ||
          (selected.resourceMemberIds?.length === selected.quantity && selected.resourceMemberIds.every(id => details.resources.some(member => member.id === id && member.enabled)))));
      })));
  });
}

/** Validate an ISO calendar date against the location's current date. */
export function isCurrentOrFutureDate(value: string, today: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value && value >= today;
}

export function isFutureSlot(value: string, now = Date.now()): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && time > now;
}

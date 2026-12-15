import type {
  SaveServiceCounterRequest,
  SaveVendorAvailabilityBlockRequest,
  SaveVendorAvailabilityExceptionRequest,
  SaveVendorServiceRequest,
  ServiceCountersResponse,
  VendorAvailabilityBlockResponse,
  VendorAvailabilityExceptionResponse,
  VendorAvailabilityResponse,
  VendorServiceResponse
} from "@shared";
import { apiRequest } from "./client";

export type ServiceAvailabilitySnapshot = { isActive: boolean; locations: Array<{ locationSlug: string; isActive: boolean | null }> };

export interface ResourceBookingPricePreview {
  locationServiceId: string;
  serviceId: string;
  serviceName: string;
  locationSlug: string;
  serviceSlug: string;
  pricingBasis: "flat_per_booking" | "per_selected_resource_duration_unit";
  effectiveUnitCents: number;
  currency: string;
  durationMinutes: number | null;
  durationVersion: string | null;
  expectedRevision: string;
  supported: boolean;
  reasonCode: string | null;
  confirmationStatus: "confirmed" | "unconfirmed" | "stale";
  confirmedAt: string | null;
  confirmedByUserId: string | null;
}

function resourceBookingPricePath(tenantSlug: string, locationSlug: string, serviceSlug: string) {
  return `/vendor/tenant/${encodeURIComponent(tenantSlug)}/locations/${encodeURIComponent(locationSlug)}/services/${encodeURIComponent(serviceSlug)}/resource-price-confirmation`;
}

export function getResourceBookingPricePreview(token: string, tenantSlug: string, locationSlug: string, serviceSlug: string, signal?: AbortSignal) {
  return apiRequest<ResourceBookingPricePreview>(resourceBookingPricePath(tenantSlug, locationSlug, serviceSlug), { token, signal });
}

export function confirmResourceBookingPrice(token: string, tenantSlug: string, locationSlug: string, serviceSlug: string, preview: ResourceBookingPricePreview) {
  return apiRequest<ResourceBookingPricePreview, { pricingBasis: ResourceBookingPricePreview["pricingBasis"]; expectedRevision: string }>(
    resourceBookingPricePath(tenantSlug, locationSlug, serviceSlug),
    { method: "POST", token, body: { pricingBasis: preview.pricingBasis, expectedRevision: preview.expectedRevision } }
  );
}

export function getServices(token: string, tenantSlug: string) {
  return apiRequest<import("@shared").VendorServicesResponse>(`/vendor/tenant/${tenantSlug}/services`, { token });
}

export function getLocationServices(token: string, tenantSlug: string) {
  return apiRequest<import("@shared").LocationServicesResponse>(`/vendor/tenant/${tenantSlug}/location-services`, { token });
}

export function checkServiceSlugAvailability(token: string, tenantSlug: string, serviceSlug: string, excludeServiceId?: string) {
  const params = new URLSearchParams({ serviceSlug });
  if (excludeServiceId) {
    params.set("excludeServiceId", excludeServiceId);
  }
  return apiRequest<{ serviceSlug: string; available: boolean; valid: boolean; message: string }>(
    `/vendor/tenant/${tenantSlug}/services/slug-availability?${params.toString()}`,
    { token }
  );
}

export function getAvailability(token: string, tenantSlug: string, locationSlug: string) {
  return apiRequest<VendorAvailabilityResponse>(
    `/vendor/tenant/${tenantSlug}/availability?location=${encodeURIComponent(locationSlug)}`,
    { token }
  );
}

export function getCounters(token: string, tenantSlug: string, locationSlug: string) {
  return apiRequest<ServiceCountersResponse>(
    `/vendor/tenant/${tenantSlug}/counters?location=${encodeURIComponent(locationSlug)}`,
    { token }
  );
}

export function saveService(token: string, tenantSlug: string, slug: string | null, body: SaveVendorServiceRequest, queueOnly = false, expected?: ServiceAvailabilitySnapshot) {
  const basePath = queueOnly ? `/vendor/tenant/${tenantSlug}/queue/services` : `/vendor/tenant/${tenantSlug}/services`;
  const path = slug ? `${basePath}/${slug}` : basePath;
  const method = slug ? "PATCH" : "POST";
  const requestBody = queueOnly
    ? { name: body.name, slug: body.slug, description: body.description, durationMinutes: body.durationMinutes, isActive: body.isActive, sortOrder: body.sortOrder, locationServices: body.locationServices?.map(({ locationSlug, isActive, sortOrder }) => ({ locationSlug, isActive, sortOrder })) }
    : body;
  if (slug && expected) return apiRequest<VendorServiceResponse>(`/vendor/tenant/${encodeURIComponent(tenantSlug)}/services/${encodeURIComponent(slug)}/location-managed`, { method: "PATCH", token, body: { service: requestBody, expected, catalogMode: queueOnly ? "queue" : "booking" } });
  return apiRequest<VendorServiceResponse, typeof requestBody>(path, { method, token, body: requestBody });
}

export function setLocationServiceStatus(token: string, tenantSlug: string, slug: string, locationSlug: string, active: boolean, expected: ServiceAvailabilitySnapshot, queueOnly = false) {
  return apiRequest<VendorServiceResponse>(`/vendor/tenant/${encodeURIComponent(tenantSlug)}/services/${encodeURIComponent(slug)}/location-status`, { method: "PATCH", token, body: { changes: [{ locationSlug, isActive: active }], expected, catalogMode: queueOnly ? "queue" : "booking" } });
}

export function deactivateService(token: string, tenantSlug: string, slug: string, queueOnly = false) {
  if (queueOnly) {
    return apiRequest<VendorServiceResponse>(`/vendor/tenant/${tenantSlug}/queue/services/${slug}`, { method: "DELETE", token });
  }
  return apiRequest<VendorServiceResponse>(`/vendor/tenant/${tenantSlug}/services/${slug}`, {
    method: "DELETE",
    token
  });
}

export function saveAvailabilityBlock(
  token: string,
  tenantSlug: string,
  blockId: string | null,
  body: SaveVendorAvailabilityBlockRequest
) {
  const path = blockId
    ? `/vendor/tenant/${tenantSlug}/availability/blocks/${blockId}`
    : `/vendor/tenant/${tenantSlug}/availability/blocks`;
  const method = blockId ? "PATCH" : "POST";
  return apiRequest<VendorAvailabilityBlockResponse, SaveVendorAvailabilityBlockRequest>(path, {
    method,
    token,
    body
  });
}

export function deleteAvailabilityBlock(token: string, tenantSlug: string, blockId: string) {
  return apiRequest<VendorAvailabilityBlockResponse>(
    `/vendor/tenant/${tenantSlug}/availability/blocks/${blockId}`,
    { method: "DELETE", token }
  );
}

export function saveAvailabilityException(
  token: string,
  tenantSlug: string,
  exceptionId: string | null,
  body: SaveVendorAvailabilityExceptionRequest
) {
  const path = exceptionId
    ? `/vendor/tenant/${tenantSlug}/availability/exceptions/${exceptionId}`
    : `/vendor/tenant/${tenantSlug}/availability/exceptions`;
  const method = exceptionId ? "PATCH" : "POST";
  return apiRequest<VendorAvailabilityExceptionResponse, SaveVendorAvailabilityExceptionRequest>(path, {
    method,
    token,
    body
  });
}

export function deleteAvailabilityException(token: string, tenantSlug: string, exceptionId: string) {
  return apiRequest<void>(`/vendor/tenant/${tenantSlug}/availability/exceptions/${exceptionId}`, {
    method: "DELETE",
    token
  });
}

export function saveCounter(token: string, tenantSlug: string, locationSlug: string, counterSlug: string | null, body: SaveServiceCounterRequest) {
  const path = counterSlug
    ? `/vendor/tenant/${tenantSlug}/counters/${counterSlug}?location=${encodeURIComponent(locationSlug)}`
    : `/vendor/tenant/${tenantSlug}/counters?location=${encodeURIComponent(locationSlug)}`;
  const method = counterSlug ? "PATCH" : "POST";
  return apiRequest<{ counter: import("@shared").ServiceCounterSummary }, SaveServiceCounterRequest>(path, {
    method,
    token,
    body
  });
}

export function deleteCounter(token: string, tenantSlug: string, locationSlug: string, counterSlug: string) {
  return apiRequest<void>(
    `/vendor/tenant/${tenantSlug}/counters/${counterSlug}?location=${encodeURIComponent(locationSlug)}`,
    { method: "DELETE", token }
  );
}

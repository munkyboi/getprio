import type {
  BookingPaymentProofAccessResponse,
  BookingSlotsResponse,
  RejectVendorBookingPaymentRequest,
  RescheduleVendorBookingRequest,
  UpdateVendorBookingStatusRequest,
  VendorBookingResponse,
  VendorBookingsResponse,
  VendorCheckInBookingRequest,
  VendorCheckInBookingResponse,
} from "@shared";
import { apiRequest, apiUpload } from "./client";
export function getBookings(
  token: string,
  tenantSlug: string,
  locationSlug: string,
  page: number,
  search: string,
  status: string,
  dateRange: [string | null, string | null],
  options: { pageSize?: number; signal?: AbortSignal; overlapDates?: boolean; sort?: "schedule" | "customer" | "reference"; direction?: "asc" | "desc"; statuses?: string[]; paymentStatuses?: string[]; checkedIn?: boolean; hasReceipt?: boolean } = {}
) {
  const statusQuery = status !== "all" ? `&status=${encodeURIComponent(status)}` : "";
  const [dateFrom, dateTo] = dateRange;
  const dateQuery = [
    dateFrom ? `scheduledDateFrom=${encodeURIComponent(dateFrom)}` : "",
    dateTo ? `scheduledDateTo=${encodeURIComponent(dateTo)}` : ""
  ]
    .filter(Boolean)
    .join("&");
  const searchQuery = search.trim() ? `&search=${encodeURIComponent(search.trim())}` : "";
  const filters = new URLSearchParams();
  if (options.sort) filters.set("sort", options.sort);
  if (options.direction) filters.set("direction", options.direction);
  if (options.statuses?.length) filters.set("statuses", options.statuses.join(","));
  if (options.paymentStatuses?.length) filters.set("paymentStatuses", options.paymentStatuses.join(","));
  if (options.checkedIn !== undefined) filters.set("checkedIn", String(options.checkedIn));
  if (options.hasReceipt !== undefined) filters.set("hasReceipt", String(options.hasReceipt));
  const extra = filters.toString();
  return apiRequest<VendorBookingsResponse>(
    `/vendor/tenant/${tenantSlug}/bookings?page=${page}&pageSize=${options.pageSize ?? 10}&location=${encodeURIComponent(locationSlug)}${statusQuery}${dateQuery ? `&${dateQuery}` : ""}${searchQuery}${options.overlapDates ? "&overlapDates=true" : ""}${extra ? `&${extra}` : ""}`,
    { token, signal: options.signal }
  );
}

export function getBookingDetail(token: string, tenantSlug: string, bookingId: string, locationSlug?: string) {
  const locationQuery = locationSlug ? `?location=${encodeURIComponent(locationSlug)}` : "";
  return apiRequest<VendorBookingResponse>(`/vendor/tenant/${tenantSlug}/bookings/${bookingId}${locationQuery}`, {
    token
  });
}

export function getBookingAlerts(token: string, tenantSlug: string, locationSlug: string) {
  return apiRequest<VendorBookingsResponse>(
    `/vendor/tenant/${tenantSlug}/bookings?page=1&pageSize=10&location=${encodeURIComponent(locationSlug)}&status=pending`,
    { token }
  );
}

export function updateBookingStatus(
  token: string,
  tenantSlug: string,
  bookingId: string,
  status: UpdateVendorBookingStatusRequest["status"]
) {
  return apiRequest<VendorBookingResponse, UpdateVendorBookingStatusRequest>(
    `/vendor/tenant/${tenantSlug}/bookings/${bookingId}/status`,
    { method: "PATCH", token, body: { status } }
  );
}

export function rescheduleBooking(token: string, tenantSlug: string, bookingId: string, scheduledStartAt: string) {
  return apiRequest<VendorBookingResponse, RescheduleVendorBookingRequest>(
    `/vendor/tenant/${tenantSlug}/bookings/${bookingId}/reschedule`,
    { method: "PATCH", token, body: { scheduledStartAt } }
  );
}

export function getRescheduleSlots(token: string, tenantSlug: string, bookingId: string, date: string) {
  return apiRequest<BookingSlotsResponse>(
    `/vendor/tenant/${tenantSlug}/bookings/${bookingId}/reschedule-slots?date=${encodeURIComponent(date)}`,
    { token }
  );
}

export function checkInBooking(
  token: string,
  tenantSlug: string,
  bookingId: string,
  body: VendorCheckInBookingRequest,
  locationQuery: string
) {
  return apiRequest<VendorCheckInBookingResponse, VendorCheckInBookingRequest>(
    `/vendor/tenant/${tenantSlug}/bookings/${bookingId}/check-in${locationQuery}`,
    { method: "POST", token, body }
  );
}

export function markBookingNoShow(token: string, tenantSlug: string, bookingId: string, locationQuery: string) {
  return apiRequest<VendorBookingResponse>(`/vendor/tenant/${tenantSlug}/bookings/${bookingId}/no-show${locationQuery}`, {
    method: "POST",
    token
  });
}

export function getBookingPaymentProof(token: string, tenantSlug: string, bookingId: string) {
  return apiRequest<BookingPaymentProofAccessResponse>(
    `/vendor/tenant/${tenantSlug}/bookings/${bookingId}/payment-proof`,
    { token }
  );
}

export function verifyBookingPayment(token: string, tenantSlug: string, bookingId: string) {
  return apiRequest<VendorBookingResponse>(`/vendor/tenant/${tenantSlug}/bookings/${bookingId}/verify-payment`, {
    method: "PATCH",
    token
  });
}

export function rejectBookingPayment(
  token: string,
  tenantSlug: string,
  bookingId: string,
  body: RejectVendorBookingPaymentRequest
) {
  return apiRequest<VendorBookingResponse, RejectVendorBookingPaymentRequest>(
    `/vendor/tenant/${tenantSlug}/bookings/${bookingId}/reject-payment`,
    { method: "PATCH", token, body }
  );
}

export interface VendorGuestLegacyQuote {
  contractVersion: 1;
  executionMode: 'parallel' | 'sequential';
  totalCents: number;
  lines: Array<{ serviceSlug: string; bookingQuantity: number; amountCents: number; currency: string; scheduledStartAt: string; scheduledEndAt: string }>;
}
export type VendorGuestQuote = (VendorGuestLegacyQuote | import('@shared/bookingSelectionV4').BookingResourcePriceQuoteV4) & { paymentRequired?: boolean };
export type VendorGuestInput = {
  locationSlug: string; serviceSlug: string; executionMode: 'parallel' | 'sequential';
  bundleItems: Array<{ serviceSlug: string; bookingQuantity: number }>;
  selectionContractVersion?: 4; catalogVersion?: string;
  serviceSelections?: import('@shared/bookingSelectionV4').BookingServiceSelectionV4[];
  scheduledStartAt?: string; date?: string; customerName?: string; customerPhone?: string;
  reviewedQuote?: VendorGuestQuote; requestKey?: string; customerEmail?: string; notifyByEmail?: boolean;
  customerRecord?: { source: 'booking' | 'ticket'; id: string };
};
const guestPath = (tenantSlug: string, suffix = '') => `/vendor/tenant/${encodeURIComponent(tenantSlug)}/bookings${suffix}`;
export function getGuestResourceCatalog(token: string, tenantSlug: string, locationSlug: string) {
  return apiRequest<import('@shared/bookingSelectionV4').BookingCatalogV4>(guestPath(tenantSlug, `/resource-catalog?locationSlug=${encodeURIComponent(locationSlug)}`), { token });
}
export function getGuestSlots(token: string, tenantSlug: string, body: VendorGuestInput, resourceMode: boolean) {
  return apiRequest<BookingSlotsResponse, VendorGuestInput>(guestPath(tenantSlug, resourceMode ? '/resource-slots' : '/legacy-slots'), { token, method: 'POST', body });
}
export function getGuestQuote(token: string, tenantSlug: string, body: VendorGuestInput, resourceMode: boolean) {
  return apiRequest<VendorGuestQuote, VendorGuestInput>(guestPath(tenantSlug, resourceMode ? '/resource-quote' : '/legacy-quote'), { token, method: 'POST', body });
}
export function createGuestBooking(token: string, tenantSlug: string, body: VendorGuestInput) {
  return apiRequest<VendorBookingResponse, VendorGuestInput>(guestPath(tenantSlug), {
    token, method: 'POST', body, headers: { 'Idempotency-Key': body.requestKey || '' }
  });
}

export type VendorCustomerMatch = { source: 'booking' | 'ticket'; id: string; name: string; email: string; phone: string; registered: boolean };
export function searchBookingCustomers(token: string, tenantSlug: string, query: string) {
  return apiRequest<{ customers: VendorCustomerMatch[] }, { query: string }>(guestPath(tenantSlug, '/customer-search'), { token, method: 'POST', body: { query } });
}
export function uploadGuestBookingPaymentProof(token: string, tenantSlug: string, bookingId: string, file: File, reference: string) {
  return apiUpload<VendorBookingResponse>(guestPath(tenantSlug, `/${encodeURIComponent(bookingId)}/payment-proof?fileName=${encodeURIComponent(file.name)}`), { token, body: file, contentType: file.type, headers: { 'X-Booking-Payment-Reference': reference } });
}

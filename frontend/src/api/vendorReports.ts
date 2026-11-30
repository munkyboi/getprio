import { apiRequest } from "./client";

export type VendorReportCounts = {
  queueTicketsServed: number;
  queueServicesCompleted: number;
  bookingRequestsCreated: number;
  bookingsActiveConfirmedForScheduledDate: number;
  bookingsCompletedForScheduledDate: number;
};

export type VendorReportsSummary = {
  scope: { tenantSlug: string; locationSlug: string; timezone: string };
  from: string;
  to: string;
  asOf: string;
  daily: Array<VendorReportCounts & { date: string }>;
  totals: VendorReportCounts;
};

const DAY_MS = 86_400_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function dateMillis(value: string): number {
  if (!DATE_PATTERN.test(value)) return NaN;
  const millis = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === value ? millis : NaN;
}

export function shiftReportDate(value: string, days: number): string {
  const millis = dateMillis(value);
  if (!Number.isFinite(millis)) throw new Error("Choose valid report dates.");
  return new Date(millis + days * DAY_MS).toISOString().slice(0, 10);
}

export function locationLocalDate(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

export function reportRange(from: string, through: string): { from: string; to: string } {
  const start = dateMillis(from);
  const end = dateMillis(through);
  const days = (end - start) / DAY_MS + 1;
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new Error("Choose a date range of 1 to 90 days.");
  }
  return { from, to: shiftReportDate(through, 1) };
}

export async function getVendorReportsSummary(
  token: string, tenantSlug: string, locationSlug: string, range: { from: string; to: string },
): Promise<VendorReportsSummary> {
  const params = new URLSearchParams({ location: locationSlug, from: range.from, to: range.to });
  const result = await apiRequest<VendorReportsSummary>(
    `/vendor/tenant/${encodeURIComponent(tenantSlug)}/reports/summary?${params}`, { token },
  );
  if (result.scope?.tenantSlug !== tenantSlug || result.scope?.locationSlug !== locationSlug || result.from !== range.from || result.to !== range.to) {
    throw new Error("Report response does not match the selected business, location, or dates.");
  }
  return result;
}

import { apiDownload } from "./client";

export function exportHistory(token: string, tenantSlug: string, locationSlug: string, range: string, format: "csv" | "pdf", signal?: AbortSignal) {
  const query = new URLSearchParams({ location: locationSlug, range, format });
  return apiDownload(`/vendor/tenant/${encodeURIComponent(tenantSlug)}/history/export?${query}`, { token, signal });
}

import columnLabels from "../../../shared/vendorHistoryExportColumns.json";

import { apiDownload } from "./client";

export type HistoryExportColumn = keyof typeof columnLabels;
export const HISTORY_EXPORT_COLUMNS = Object.keys(columnLabels) as HistoryExportColumn[];
export const HISTORY_EXPORT_COLUMN_LABELS = columnLabels;

export function exportHistory(token: string, tenantSlug: string, locationSlug: string, range: string, format: "csv" | "pdf", signal?: AbortSignal, columns?: readonly HistoryExportColumn[]) {
  const query = new URLSearchParams({ location: locationSlug, range, format });
  if (columns !== undefined) query.set("columns", columns.join(","));
  return apiDownload(`/vendor/tenant/${encodeURIComponent(tenantSlug)}/history/export?${query}`, { token, signal });
}

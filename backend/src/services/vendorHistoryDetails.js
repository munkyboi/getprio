const exportLabels = require("../../../shared/vendorHistoryExportColumns.json");
const { DEFAULT_TIMEZONE, isValidTimeZone, normalizeTimeZone } = require("../utils/timezones");

const EXPORT_COLUMNS = Object.keys(exportLabels);
const LEGACY_COLUMNS = ["ticket", "customer", "status", "updated"];
const CSV_DURATION_COLUMNS = new Set(["queueWait", "serviceDuration"]);
const MISSING = "Not recorded";

function recordedTime(value) {
  if (!value) return null;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toISOString() : null;
}

function elapsedSeconds(start, end) {
  if (!start || !end) return null;
  const elapsed = Date.parse(end) - Date.parse(start);
  return elapsed >= 0 ? Math.floor(elapsed / 1000) : null;
}

function historyServiceDetails(row) {
  const joinedAt = recordedTime(row.history_joined_at);
  const serviceStartedAt = recordedTime(row.service_started_at);
  const serviceEndedAt = recordedTime(row.service_ended_at);
  const servedAt = row.status === "served"
    ? recordedTime(row.served_at) || (row.service_outcome === "completed" ? serviceEndedAt : null)
    : null;
  return {
    joinedAt,
    serviceStartedAt,
    servedAt,
    queueWaitSeconds: elapsedSeconds(joinedAt, serviceStartedAt),
    // A workflow's ticket-wide interval includes time waiting between stations.
    serviceDurationSeconds: row.history_multi_station ? null : elapsedSeconds(serviceStartedAt, serviceEndedAt || servedAt),
    assignedStaffNames: row.assigned_staff_names || [],
    startedByName: serviceStartedAt ? row.started_by_name || null : null,
    completedByName: servedAt || (row.service_outcome === "completed" && serviceEndedAt)
      ? row.completed_by_name || null
      : null
  };
}

function toCsvCell(value) {
  const cell = String(value ?? "");
  // Keep names and other text literal when opened in spreadsheet software.
  const safe = /^[\t\r\n]|^\s*[=+@-]/u.test(cell) ? `'${cell}` : cell;
  return `"${safe.replace(/"/g, '""')}"`;
}

function parseHistoryExportColumns(value) {
  if (value === undefined) return LEGACY_COLUMNS;
  if (typeof value === "string" && value.length <= EXPORT_COLUMNS.join(",").length) {
    const requested = value.split(",");
    const selected = new Set(requested);
    const allowed = EXPORT_COLUMNS.filter(key => selected.has(key));
    if (allowed.length > 0 && selected.size === allowed.length && requested.length === allowed.length) return allowed;
  }
  throw Object.assign(new Error("Choose at least one supported export column."), { statusCode: 400 });
}

function historyExportValues(ticket, date, seconds) {
  return {
    ticket: ticket.ticketNumber,
    customer: ticket.customerName,
    status: ticket.status,
    updated: date(ticket.updatedAt),
    joined: date(ticket.joinedAt),
    serviceStarted: date(ticket.serviceStartedAt),
    served: date(ticket.servedAt),
    queueWait: seconds(ticket.queueWaitSeconds),
    serviceDuration: seconds(ticket.serviceDurationSeconds),
    assignedStaff: ticket.assignedStaffNames?.join(", "),
    startedBy: ticket.startedByName,
    completedBy: ticket.completedByName
  };
}

function buildHistoryCsv(tickets, columns = LEGACY_COLUMNS) {
  const labels = columns.map(key => CSV_DURATION_COLUMNS.has(key) ? `${exportLabels[key]} (seconds)` : exportLabels[key]);
  return [labels, ...tickets.map(ticket => {
    const values = historyExportValues(ticket, value => value, value => value);
    return columns.map(key => values[key]);
  })].map(row => row.map(toCsvCell).join(",")).join("\n");
}

function formatElapsed(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return MISSING;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return [hours && `${hours}h`, minutes && `${minutes}m`, `${seconds % 60}s`].filter(Boolean).join(" ");
}

function writeHistoryPdf(doc, { tenantName, range, tickets, timezone, columns = LEGACY_COLUMNS }) {
  const timeZone = isValidTimeZone(timezone) ? normalizeTimeZone(timezone) : DEFAULT_TIMEZONE;
  const dateFormat = new Intl.DateTimeFormat("en-PH", { dateStyle: "medium", timeStyle: "medium", timeZone });
  const stamp = value => {
    const date = recordedTime(value);
    return date ? dateFormat.format(new Date(date)) : MISSING;
  };

  doc.fontSize(18).fillColor("#111").text(`${tenantName} history export`);
  doc.fontSize(10).fillColor("#555").text(`Range: ${range} | Time zone: ${timeZone}`);
  doc.moveDown();
  if (!tickets.length) doc.text("No queue records in this range.");

  for (const ticket of tickets) {
    const values = historyExportValues(ticket, stamp, formatElapsed);
    const details = columns.map(key => `${exportLabels[key]}: ${values[key] || MISSING}`).join("\n");
    doc.fontSize(10).fillColor("#111");
    if (doc.y + doc.heightOfString(details) > doc.page.height - doc.page.margins.bottom) doc.addPage();
    doc.text(details);
    doc.moveDown();
  }
}

module.exports = { historyServiceDetails, parseHistoryExportColumns, buildHistoryCsv, writeHistoryPdf };

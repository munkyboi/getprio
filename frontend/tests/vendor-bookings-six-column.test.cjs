const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../src/pages/VendorDashboardPage.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "../src/vendor/styles.css"), "utf8");
const advanced = fs.readFileSync(path.join(__dirname, "../src/vendor/booking/BookingTableToolbar.tsx"), "utf8");
const tableStart = source.indexOf('<ScrollArea className="booking-scroll-area"');
const tableEnd = source.indexOf("</ScrollArea>", tableStart);
assert.ok(tableStart > 0 && tableEnd > tableStart, "bookings retain the horizontal ScrollArea");
const table = source.slice(tableStart, tableEnd);
const row = table.slice(table.indexOf("<BookingTableRow"), table.indexOf("</BookingTableRow>"));

test("booking list offers configurable columns and retains essential accessible actions", () => {
  const cells = [...row.matchAll(/<QueueTableCell role="cell" data-label="([^"]+)">/g)].map((match) => match[1]);
  assert.deepEqual(cells, ["ID", "Reference", "Customer Name", "Schedule", "Status and Payment", "Checked in", "Receipt on file", "Actions"]);
  for (const key of ["reference", "customer", "schedule", "status", "checkedIn", "receipt"]) assert.ok(table.includes(`bookingColumns.includes("${key}")`), key);
  assert.match(table, /aria-label=\{booking\.checkedInAt \? "Checked in: Yes" : "Checked in: No"\}/);
  assert.match(table, /aria-label=\{booking\.hasPaymentProof \|\| booking\.paymentProof \? "Receipt on file: Yes" : "Receipt on file: No"\}/);
  assert.match(row, /openBookingDetail\(booking\.id\)/);
  assert.match(row, /getBookingStatusBadgeVariant\(booking\)/);
  assert.match(row, /getBookingPaymentBadgeVariant\(booking\)/);
  assert.match(row, /Checked in/);
  assert.match(row, /No-show/);
  assert.match(row, /hasExpired \? "expired" : booking\.status/);
  assert.match(row, /\{actionButtons\}/);
});

test("secondary details stay on the detail page, while table actions remain reachable", () => {
  for (const excluded of [
    "booking.customerEmail", "booking.customerPhone", "booking.createdAt",
    "primaryServiceItem", "displayedServiceItems", "displayedTotalCents",
    "bookingProofLabel", "booking.expirationReason",
  ]) {
    assert.equal(row.includes(excluded), false, excluded);
  }
  assert.match(source, /function renderBookingDetailPage\(\)/);
  const listFooter = source.slice(tableEnd, source.indexOf("function renderRescheduleDialog()", tableEnd));
  assert.match(listFooter, /bookingPage/);
  assert.match(listFooter, /bookingPagination/);
  assert.match(table, /role: "region",[\s\S]*?"aria-label": "Booking requests table",[\s\S]*?tabIndex: 0/);
  assert.match(table, /onScroll: \(event\) => \{[\s\S]*?dataset\.scrolled/);
  assert.match(styles, /\.booking-scroll-area \.ops-data-table \{ width: max-content; min-width: 100%; table-layout: auto; \}/);
  assert.match(styles, /\.booking-scroll-area \.ops-data-table td:nth-child\(6\) \{ max-width: none; width: 1%; \}/);
  assert.match(styles, /\.booking-scroll-area \.ops-data-table td:nth-child\(6\) \.ops-row \{ flex-wrap: nowrap; \}/);
  assert.match(styles, /\.booking-scroll-area \[data-slot="scroll-area-viewport"\]\[data-scrolled="true"\] \{[^}]*mask-image:linear-gradient\(to right,transparent,#000 14px\)/);
  assert.match(styles, /\.ops-data-table tbody td::before \{ content: attr\(data-label\)/);
});

test("booking filters and actions retain shadcn controls and aligned touch targets", () => {
  const toolbar = source.slice(source.indexOf('className="request-table-toolbar booking-table-toolbar"'), tableStart);
  const detail = source.slice(source.indexOf("function renderBookingDetailPage()"), source.indexOf("function renderTenantsSection()", source.indexOf("function renderBookingDetailPage()")));
  assert.match(toolbar, /<QueueInput\s+aria-label="Search booking requests"/);
  assert.match(toolbar, /<OperationSelect\s+data=\{bookingStatusFilterOptions\}\s+label="Status"/);
  assert.doesNotMatch(toolbar, /<DateRangePicker/);
  assert.match(advanced, /<DateRangePicker value=\{dates\} onChange=\{setDates\}/);
  assert.match(advanced, /aria-label="Columns"/);
  assert.match(toolbar, /className="booking-clear-filters"[\s\S]*?variant="outline"[\s\S]*?Clear filters/);
  assert.match(detail, /className="ops-row booking-detail-footer-actions"/);
  for (const label of ["View pending bookings", "Check in customer", "Reschedule", "Confirm", "Cancel", "Back to bookings", "View proof", "Verify payment"]) {
    assert.ok(detail.includes(label), label);
  }
  assert.equal(detail.includes("<button"), false, "detail actions use the shadcn button wrapper");
  assert.match(styles, /\.booking-table-toolbar :is\(\[data-slot="input"\], \[data-slot="select-trigger"\], \.date-range-trigger, \.booking-clear-filters\) \{[^}]*min-height:44px; border-color:var\(--input\)/);
  assert.match(styles, /\.booking-detail-footer-actions \[data-slot="button"\] \{ min-height: 44px; \}/);
  assert.match(styles, /\.vendor-workspace\[data-vendor-theme=dark\] \.booking-table-toolbar \.request-search-field > \[data-slot="input"\] \{ background:var\(--background\); \}/);
});

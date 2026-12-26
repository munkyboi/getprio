require('tsx/cjs');
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const esbuild = require("esbuild");

const source = fs.readFileSync(path.join(__dirname, "../src/pages/VendorDashboardPage.tsx"), "utf8");
const start = source.indexOf("function getBookingStatusBadgeVariant(");
const end = source.indexOf("function isCheckedInBookingTicket(", start);
assert.ok(start > 0 && end > start, "booking action and badge helpers exist");
const helpers = `${source.slice(start, end)}\nmodule.exports = { getBookingStatusBadgeVariant, getBookingPaymentBadgeVariant };`;
const compiled = esbuild.transformSync(helpers, { loader: "ts", format: "cjs" }).code;
const context = { module: { exports: {} } };
vm.runInNewContext(compiled, context);
const { getBookingStatusBadgeVariant, getBookingPaymentBadgeVariant } = context.module.exports;
const { bookingActionAvailability } = require("../src/vendor/booking/bookingActionAvailability.ts");
const canRescheduleVendorBookingDetail = (booking, canAdmin) => bookingActionAvailability(booking, canAdmin).canReschedule;

function booking(overrides = {}) {
  return {
    status: "confirmed", paymentStatus: "paid", checkedInAt: null,
    linkedTicket: null, noShowAt: null, expiredAt: null,
    paymentVerifiedAt: "2026-11-29T01:00:00.000Z", paymentRejectedAt: null,
    ...overrides,
  };
}

test("authorized confirmed and rescheduled details offer reschedule before arrival", () => {
  assert.equal(canRescheduleVendorBookingDetail(booking(), true), true);
  assert.equal(canRescheduleVendorBookingDetail(booking({ status: "rescheduled" }), true), true);
  assert.equal(canRescheduleVendorBookingDetail(booking({ status: "pending" }), true), true);
  assert.equal(canRescheduleVendorBookingDetail(booking(), false), false);
  for (const stale of [
    { status: "canceled" }, { status: "completed" }, { status: "reviewed" },
    { checkedInAt: "2026-11-29T01:00:00.000Z" }, { linkedTicket: { id: 1 } },
    { noShowAt: "2026-11-29T01:00:00.000Z" }, { expiredAt: "2026-11-29T01:00:00.000Z" },
  ]) {
    assert.equal(canRescheduleVendorBookingDetail(booking(stale), true), false, JSON.stringify(stale));
  }
  const detail = source.slice(source.indexOf("function renderBookingDetailPage()"), source.indexOf("Back to bookings", source.indexOf("function renderBookingDetailPage()")));
  assert.match(detail, /detailActions\?\.canReschedule/);
  assert.equal((detail.match(/>\s*Reschedule\s*</g) || []).length, 1, "detail has one reschedule action");
  assert.match(detail, /Boolean\(busyAction\) \|\| detailPaymentGateActive/);
  assert.match(detail, /onClick=\{\(\) => openRescheduleDialog\(detailBooking\)\}/);
});

test("booking and payment badges use semantic variants for each state", () => {
  for (const [status, variant] of [
    ["confirmed", "success"], ["pending", "warning"], ["rescheduled", "info"],
    ["canceled", "destructive"], ["missed", "destructive"], ["unfulfilled", "destructive"],
    ["disputed", "warning"], ["completed", "secondary"],
  ]) {
    assert.equal(getBookingStatusBadgeVariant(booking({ status })), variant);
  }
  assert.equal(getBookingStatusBadgeVariant(booking({ expiredAt: "now" })), "destructive");
  assert.equal(getBookingStatusBadgeVariant(booking({ noShowAt: "now" })), "destructive");
  assert.equal(getBookingPaymentBadgeVariant(booking()), "success");
  assert.equal(getBookingPaymentBadgeVariant(booking({ paymentStatus: "pending", paymentVerifiedAt: null })), "warning");
  assert.equal(getBookingPaymentBadgeVariant(booking({ paymentStatus: "pending", paymentVerifiedAt: null, paymentRejectedAt: "now" })), "destructive");
  assert.equal(getBookingPaymentBadgeVariant(booking({ paymentStatus: "failed", paymentVerifiedAt: null })), "destructive");
  assert.equal(getBookingPaymentBadgeVariant(booking({ paymentStatus: "unpaid", paymentVerifiedAt: null })), "secondary");
  assert.match(source, /<QueueBadge variant=\{getBookingStatusBadgeVariant\(detailBooking\)\}>/);
  assert.match(source, /<QueueBadge variant=\{getBookingPaymentBadgeVariant\(detailBooking\)\}>/);
});

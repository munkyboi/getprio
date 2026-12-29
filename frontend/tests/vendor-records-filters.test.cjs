require("tsx/cjs");

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  clientVisitRangePredicate, getHistoryPeriodOptions, historyActivityPeriodPredicate
} = require("../src/vendor/vendorRecordsFilters.ts");

test("History presets follow the loaded entitlement rather than the export options", () => {
  assert.deepEqual(getHistoryPeriodOptions(undefined).map(p => p.value), ["all"]);
  assert.deepEqual(getHistoryPeriodOptions(7).map(p => p.value), ["all", "today", "week"]);
  assert.deepEqual(getHistoryPeriodOptions(90).map(p => p.value), ["all", "today", "week", "month", "quarter"]);
  assert.equal(getHistoryPeriodOptions(365).at(-1).value, "year");
});

test("History uses the location's inclusive calendar days and ignores malformed timestamps for explicit periods", () => {
  const now = new Date("2026-12-28T16:30:00Z"); // Dec 29 in Manila
  const today = historyActivityPeriodPredicate("today", "Asia/Manila", now);
  assert.equal(today("2026-12-28T15:59:59.999Z"), false);
  assert.equal(today("2026-12-28T16:00:00.000Z"), true);
  assert.equal(today("2026-12-29T15:59:59.999Z"), true);
  assert.equal(today("2026-12-29T16:00:00.000Z"), false);
  assert.equal(today("invalid"), false);
  const week = historyActivityPeriodPredicate("week", "Asia/Manila", now);
  assert.equal(week("2026-12-22T16:00:00.000Z"), true);
  assert.equal(week("2026-12-22T15:59:59.999Z"), false);
  assert.equal(historyActivityPeriodPredicate("all", "Asia/Manila", now)(null), true);
  assert.equal(historyActivityPeriodPredicate("today", "Legacy/Invalid", now)("2026-12-28T16:00:00.000Z"), true);
});

test("Clients date filters include both latest-visit boundary dates and allow open-ended ranges", () => {
  const first = new Date(2026, 11, 28, 12);
  const last = new Date(2026, 11, 29, 12);
  const matches = clientVisitRangePredicate([first, last]);
  assert.equal(matches(new Date(2026, 11, 28, 0)), true);
  assert.equal(matches(new Date(2026, 11, 29, 23, 59, 59, 999)), true);
  assert.equal(matches(new Date(2026, 11, 30, 0)), false);
  assert.equal(matches(null), false);
  assert.equal(clientVisitRangePredicate([null, last])(new Date(2026, 11, 27, 0)), true);
  assert.equal(clientVisitRangePredicate([first, null])(new Date(2026, 11, 30, 0)), true);
});

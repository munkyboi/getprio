const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "../src/vendor/booking/bookingListRoute.ts"), "utf8");
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const routeModule = { exports: {} };
new Function("module", "exports", output)(routeModule, routeModule.exports);
const { readBookingListRoute, replaceBookingListRouteInHistory, writeBookingListRoute } = routeModule.exports;

test("booking detail route carries the table view and business context back to bookings", () => {
  const search = writeBookingListRoute("?workspace=operations&business=main&location=main", {
    search: "Ben",
    status: "pending",
    hideNonActive: false,
    from: new Date(2026, 10, 29),
    to: new Date(2026, 10, 30),
    page: 3,
  });
  const params = new URLSearchParams(search);
  assert.equal(params.get("business"), "main");
  assert.equal(params.get("location"), "main");
  const restored = readBookingListRoute(search);
  assert.equal(restored.search, "Ben");
  assert.equal(restored.status, "pending");
  assert.equal(restored.page, 3);
  assert.equal(restored.from.getDate(), 29);
  assert.equal(restored.to.getDate(), 30);
});

test("invalid booking view parameters fall back to a safe table view", () => {
  const restored = readBookingListRoute("?bookingStatus=unknown&bookingPage=-2&bookingFrom=2026-02-30");
  assert.equal(restored.status, "all");
  assert.equal(restored.page, 1);
  assert.equal(restored.from, null);
});

test("booking detail return retains the selected calendar view", () => {
  const search = writeBookingListRoute("?business=main", { search: "", status: "all", hideNonActive: false, from: null, to: null, page: 1, view: "calendar", calendarView: "week", calendarDate: "2026-03-08" });
  assert.equal(readBookingListRoute(search).view, "calendar");
  assert.equal(readBookingListRoute(search).calendarView, "week");
  assert.equal(readBookingListRoute(search).calendarDate, "2026-03-08");
  assert.equal(readBookingListRoute("?bookingView=unknown").view, "table");
});

test("calendar navigation updates only the current history entry and preserves router state", () => {
  const routerState = { idx: 7, key: "synthetic" };
  const calls = [];
  const history = { state: routerState, replaceState: (...args) => calls.push(args) };
  const location = { pathname: "/dashboard/bookings", search: "?business=main&location=main", hash: "#section" };
  replaceBookingListRouteInHistory(location, history, { search: "", status: "all", hideNonActive: false, from: null, to: null, page: 1, view: "calendar", calendarView: "week", calendarDate: "2026-03-08" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], routerState);
  const parsed = new URL(calls[0][2], "https://vendor.example");
  assert.equal(parsed.pathname, location.pathname);
  assert.equal(parsed.hash, location.hash);
  assert.equal(parsed.searchParams.get("location"), "main");
  const state = readBookingListRoute(parsed.search);
  assert.equal(state.view, "calendar");
  assert.equal(state.calendarView, "week");
  assert.equal(state.calendarDate, "2026-03-08");
});

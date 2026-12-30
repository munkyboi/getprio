const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getAllowedHistoryExportRanges,
  shouldEnableVendorDashboardBootstrap,
  shouldLoadPeriodUsage
} = require("../src/lib/vendorDashboardBootstrap.js");

test("vendor dashboard bootstrap does not require a location slug before it can load billing", () => {
  assert.equal(shouldEnableVendorDashboardBootstrap("token-1", "picklebois"), true);
  assert.equal(shouldEnableVendorDashboardBootstrap("token-1", ""), false);
  assert.equal(shouldEnableVendorDashboardBootstrap("", "picklebois"), false);
});

test("vendor dashboard bootstrap stays off while privileged MFA enrollment is required", () => {
  assert.equal(shouldEnableVendorDashboardBootstrap("token-1", "picklebois", true), false);
});

test("missing history export ranges cannot crash the dashboard after MFA enrollment", () => {
  assert.deepEqual(getAllowedHistoryExportRanges(undefined), []);
  assert.deepEqual(getAllowedHistoryExportRanges({ allowedHistoryExportRanges: undefined }), []);
  assert.deepEqual(
    getAllowedHistoryExportRanges({ allowedHistoryExportRanges: ["today", "month"] }),
    ["today", "month"]
  );
});

test("period usage remains available in Billing and Reports for owners and admins", () => {
  assert.equal(shouldLoadPeriodUsage({ isOwner: true, section: "account", accountTab: "billing" }), true);
  assert.equal(shouldLoadPeriodUsage({ isAdmin: true, section: "reports", accountTab: "profile" }), true);
  assert.equal(shouldLoadPeriodUsage({ isOwner: true, section: "account", accountTab: "profile" }), false);
  assert.equal(shouldLoadPeriodUsage({ isOwner: true, section: "account", accountTab: "subscription" }), false);
  assert.equal(shouldLoadPeriodUsage({ section: "account", accountTab: "billing" }), false);
});

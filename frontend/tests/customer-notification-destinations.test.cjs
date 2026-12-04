require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const { notificationTarget } = require("../src/customer/components/account/inboxPresentation.ts");
test("notification actions use only item-specific safe destinations", () => {
  assert.deepEqual(notificationTarget("/account/bookings/42"), { to: "/account/bookings/42", label: "View booking" });
  assert.deepEqual(notificationTarget("/ticket/vendor/branch?ticket=ABC123"), { to: "/ticket/vendor/branch?ticket=ABC123", label: "View ticket" });
  for (const path of [null, undefined, "//evil.test", "https://evil.test/account/bookings/42", "/account/bookings", "/ticket/vendor?ticket=ABC", "/account/bookings/42?next=evil"]) assert.equal(notificationTarget(path), null);
});

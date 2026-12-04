require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const { notificationTarget } = require("../src/customer/components/account/inboxPresentation.ts");
test("notification actions use only item-specific safe destinations", () => {
  assert.deepEqual(notificationTarget("/account/bookings/42"), { to: "/account/bookings/42", label: "View booking" });
  assert.deepEqual(notificationTarget("/ticket/vendor/branch?ticket=ABC123"), { to: "/ticket/vendor/branch?ticket=ABC123", label: "View ticket" });
  for (const path of [null, undefined, "//evil.test", "https://evil.test/account/bookings/42", "/account/bookings", "/ticket/vendor?ticket=ABC", "/account/bookings/42?next=evil"]) assert.equal(notificationTarget(path), null);
});

test("recent notification preview does not send unlinked items to the inbox", () => {
  const fs = require("node:fs");
  const shell = fs.readFileSync(require("node:path").join(__dirname, "../src/customer/CustomerShell.tsx"), "utf8");
  const start = shell.indexOf("export function NotificationPreview");
  const preview = shell.slice(start, shell.indexOf("function NotificationMenu", start));
  assert.match(preview, /notificationTarget\(notification\.targetUrl\)/);
  assert.match(preview, /<Link to=\{target\.to\}/);
  assert.doesNotMatch(preview, /to="\/inbox"/);
  assert.match(preview, /customer-notification-preview-static/);
});

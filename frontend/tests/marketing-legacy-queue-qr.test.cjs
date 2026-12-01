require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveLegacyQueueJoinRedirect } = require("../src/surfaces/legacyQueueJoinRedirect.ts");

const marketing = "https://getprio.online/";
const customer = "https://app.getprio.online/";
const id = "b6ca8d07-f6fd-4464-89ef-f17198f5f603";
const resolve = (href, from = marketing, to = customer) =>
  resolveLegacyQueueJoinRedirect(href, from, to);

test("old marketing QR opens the matching Customer queue with only its expected parameters", () => {
  assert.equal(
    resolve(`https://getprio.online/join/sample-vendor/main?source=qr&id=${id}`),
    `https://app.getprio.online/join/sample-vendor/main?source=qr&id=${id}`,
  );
  assert.equal(
    resolve(`https://getprio.online/join/sample-vendor/main/?id=${id}&source=qr`),
    `https://app.getprio.online/join/sample-vendor/main?source=qr&id=${id}`,
  );
  assert.equal(
    resolve("https://getprio.online/join/another-vendor/second-location"),
    "https://app.getprio.online/join/another-vendor/second-location",
  );
});

test("local marketing QR follows configured local Customer origin", () => {
  assert.equal(
    resolve(`http://localhost:5190/join/sample-vendor/main?source=qr&id=${id}`, "http://localhost:5190", "http://localhost:5191"),
    `http://localhost:5191/join/sample-vendor/main?source=qr&id=${id}`,
  );
});

test("rejects untrusted origins, looping destinations, malformed routes, and extra QR data", () => {
  const invalid = [
    `https://evil.example/join/sample-vendor/main?source=qr&id=${id}`,
    `https://getprio.online.evil.example/join/sample-vendor/main?source=qr&id=${id}`,
    `https://user:pass@getprio.online/join/sample-vendor/main?source=qr&id=${id}`,
    `https://getprio.online/join/sample-vendor/main?source=qr&id=${id}#ticket`,
    `https://getprio.online/join/sample-vendor/main?source=qr&id=${id}&next=https://evil.example`,
    `https://getprio.online/join/sample-vendor/main?source=qr&id=${id}&id=${id}`,
    `https://getprio.online/join/sample-vendor/main?source=qr&id=not-a-uuid`,
    "https://getprio.online/join/sample-vendor/main?source=qr",
    "https://getprio.online/join/sample-vendor/main?source=web",
    "https://getprio.online/join/sample-vendor/%2Fadmin",
    "https://getprio.online/join/sample-vendor/../other",
    "https://getprio.online/join/sample-vendor/%2e%2e/other",
    "https://getprio.online/join/sample-vendor/%252e%252e/other",
    "https://getprio.online/join/sample-vendor\\..\\other",
    "https://getprio.online/join/sample-vendor/%5cother",
    "https://getprio.online/join/sample-vendor/main/extra",
    "https://getprio.online/dashboard/queue",
  ];
  for (const href of invalid) assert.equal(resolve(href), null, href);
  assert.equal(resolve(`https://getprio.online/join/sample-vendor/main?source=qr&id=${id}`, marketing, marketing), null);
});

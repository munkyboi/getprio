require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { resolveVendorProfileMedia } = require("../src/utils/vendorTheme.ts");

const ticketPage = fs.readFileSync(
  path.resolve(__dirname, "../src/customer/pages/CustomerTicketDetailsPage.tsx"),
  "utf8",
);

test("ticket uses the same location-first media selection as vendor details and queue join", () => {
  const expectedSelection = /resolveVendorProfileMedia\(\s*s\?\.publicBoardTheme\?\.theme,\s*s\?\.businessProfileTheme\?\.theme,\s*\)/;
  assert.match(ticketPage, expectedSelection);

  for (const page of [
    "CustomerVendorDetailsPage.tsx",
    "CustomerQueueJoinPage.tsx",
  ]) {
    const source = fs.readFileSync(path.resolve(__dirname, "../src/customer/pages", page), "utf8");
    assert.match(source, /resolveVendorProfileMedia\(/);
    assert.match(source, /publicBoardTheme\?\.theme/);
    assert.match(source, /businessProfileTheme\?\.theme/);
  }
});

test("selected location's media wins while missing fields inherit business media", () => {
  const business = { logoUrl: "/business-logo.png", backgroundImageUrl: "/business-cover.png", logoFit: "contain", backgroundImageFit: "cover" };
  const location = { logoUrl: "/location-logo.png", backgroundImageUrl: "", logoFit: "cover", backgroundImageFit: "contain" };
  assert.deepEqual(resolveVendorProfileMedia(location, business), {
    ...location,
    backgroundImageUrl: business.backgroundImageUrl,
    backgroundImageFit: business.backgroundImageFit,
  });
  assert.equal(resolveVendorProfileMedia({ ...location, logoUrl: "" }, business).logoUrl, business.logoUrl);
  assert.deepEqual(resolveVendorProfileMedia(null, business), business);
  assert.equal(resolveVendorProfileMedia(null, null), null);
});

test("ticket keeps the shared media component's load-error fallback", () => {
  const media = fs.readFileSync(path.resolve(__dirname, "../src/customer/components/details/BusinessMedia.tsx"), "utf8");
  assert.match(ticketPage, /<BusinessMedia theme=\{theme\} name=\{m\.businessName\}/);
  assert.match(media, /onError=\{\(\) => setFailedLogo\(logo\)\}/);
  assert.match(media, /src=\{failedLogo === logo \? defaultLogo : logo\}/);
  assert.match(media, /onError=\{\(\) => setFailedCover\(cover\)\}/);
  assert.match(media, /src=\{failedCover === cover \? fallback : cover\}/);
});

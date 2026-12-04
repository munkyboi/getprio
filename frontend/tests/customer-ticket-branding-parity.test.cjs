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

test("ticket uses the same media resolver as vendor details and queue join", () => {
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

test("business default logo and its fit win while location cover remains selected", () => {
  const business = { logoUrl: "/business-logo.png", backgroundImageUrl: "/business-cover.png", logoFit: "contain", backgroundImageFit: "cover" };
  const location = { logoUrl: "/location-logo.png", backgroundImageUrl: "/location-cover.png", logoFit: "cover", backgroundImageFit: "contain" };
  assert.deepEqual(resolveVendorProfileMedia(location, business), {
    ...location,
    logoUrl: business.logoUrl,
    logoFit: business.logoFit,
  });
  assert.deepEqual(resolveVendorProfileMedia({ ...location, backgroundImageUrl: "" }, business), {
    ...location,
    logoUrl: business.logoUrl,
    logoFit: business.logoFit,
    backgroundImageUrl: business.backgroundImageUrl,
    backgroundImageFit: business.backgroundImageFit,
  });
});

test("historical location logo and fit are used only when business logo is absent", () => {
  const business = { logoUrl: "", logoFit: "contain", backgroundImageUrl: "/business-cover.png" };
  const location = { logoUrl: "/location-logo.png", logoFit: "cover", backgroundImageUrl: "/location-cover.png" };
  const resolved = resolveVendorProfileMedia(location, business);
  assert.equal(resolved.logoUrl, location.logoUrl);
  assert.equal(resolved.logoFit, location.logoFit);
  assert.equal(resolved.backgroundImageUrl, location.backgroundImageUrl);
  assert.deepEqual(resolveVendorProfileMedia({ ...location, logoUrl: "" }, { ...business, logoUrl: "/default.png", logoFit: "contain" }), {
    ...location,
    logoUrl: "/default.png",
    logoFit: "contain",
  });
  assert.deepEqual(resolveVendorProfileMedia(location, null), location);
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

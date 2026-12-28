require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { buildVendorThemeStyle, getVendorLogoBackgroundColor, resolveCustomerBusinessMedia, resolveVendorProfileMedia } = require("../src/utils/vendorTheme.ts");
const { BusinessMedia } = require("../src/customer/components/details/BusinessMedia.tsx");

const ticketPage = fs.readFileSync(
  path.resolve(__dirname, "../src/customer/pages/CustomerTicketDetailsPage.tsx"),
  "utf8",
);

test("ticket uses the same media resolver as vendor details and queue join", () => {
  const expectedSelection = /resolveCustomerBusinessMedia\(\s*s\?\.publicBoardTheme\?\.theme,\s*s\?\.businessProfileTheme\?\.theme,\s*\)/;
  assert.match(ticketPage, expectedSelection);

  for (const page of [
    "CustomerVendorDetailsPage.tsx",
    "CustomerQueueJoinPage.tsx",
  ]) {
    const source = fs.readFileSync(path.resolve(__dirname, "../src/customer/pages", page), "utf8");
    assert.match(source, /resolveCustomerBusinessMedia\(/);
    assert.match(source, /publicBoardTheme\?\.theme/);
    assert.match(source, /businessProfileTheme\?\.theme/);
  }
});

test("Customer displays use the business cover and its fit with a legacy location fallback", () => {
  const business = { logoUrl: "/business-logo.png", logoFit: "cover", backgroundImageUrl: "/business-cover.png", backgroundImageFit: "contain" };
  const location = { logoUrl: "/location-logo.png", logoFit: "contain", backgroundImageUrl: "/location-cover.png", backgroundImageFit: "cover" };
  const selected = resolveCustomerBusinessMedia(location, business);
  assert.deepEqual(selected, { ...business, logoBackgroundColor: "" });
  assert.deepEqual(resolveCustomerBusinessMedia(location, { ...business, backgroundImageUrl: "" }), {
    ...location, logoUrl: business.logoUrl, logoFit: business.logoFit, logoBackgroundColor: "",
  });
  assert.equal(resolveCustomerBusinessMedia(null, null), null);
  const markup = renderToStaticMarkup(React.createElement(BusinessMedia, { theme: selected, name: "Test vendor" }));
  assert.match(markup, /src="\/business-cover.png" style="object-fit:contain"/);
  assert.doesNotMatch(markup, /location-cover/);
});

test("business default logo and its fit win while location cover remains selected", () => {
  const business = { logoUrl: "/business-logo.png", backgroundImageUrl: "/business-cover.png", logoFit: "contain", backgroundImageFit: "cover" };
  const location = { logoUrl: "/location-logo.png", backgroundImageUrl: "/location-cover.png", logoFit: "cover", backgroundImageFit: "contain" };
  assert.deepEqual(resolveVendorProfileMedia(location, business), {
    ...location,
    logoUrl: business.logoUrl,
    logoFit: business.logoFit,
    logoBackgroundColor: "",
  });
  assert.deepEqual(resolveVendorProfileMedia({ ...location, backgroundImageUrl: "" }, business), {
    ...location,
    logoUrl: business.logoUrl,
    logoFit: business.logoFit,
    logoBackgroundColor: "",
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
    logoBackgroundColor: "",
  });
  assert.deepEqual(resolveVendorProfileMedia(location, null), { ...location, logoBackgroundColor: "" });
  assert.deepEqual(resolveVendorProfileMedia(null, business), { ...business, logoBackgroundColor: "" });
  assert.equal(resolveVendorProfileMedia(null, null), null);
});

test("the background color follows the selected logo, including explicit transparency", () => {
  const location = { logoUrl: "/location.png", logoFit: "cover", logoBackgroundColor: "#AABBCCDD" };
  const business = { logoUrl: "/business.png", logoFit: "contain", logoBackgroundColor: "#00000000" };
  const selected = resolveVendorProfileMedia(location, business);
  assert.equal(selected.logoUrl, business.logoUrl);
  assert.equal(selected.logoFit, business.logoFit);
  assert.equal(selected.logoBackgroundColor, "#00000000");
  assert.equal(getVendorLogoBackgroundColor(selected), "#00000000");
  assert.equal(buildVendorThemeStyle(selected)["--vendor-theme-logo-custom-bg"], "#00000000");

  const withoutBusinessColor = resolveVendorProfileMedia(location, { ...business, logoBackgroundColor: "" });
  assert.equal(withoutBusinessColor.logoBackgroundColor, "");
  assert.equal(getVendorLogoBackgroundColor(withoutBusinessColor), undefined);
  assert.equal(buildVendorThemeStyle(withoutBusinessColor)["--vendor-theme-logo-custom-bg"], undefined);

  const legacyLocation = resolveVendorProfileMedia(location, { ...business, logoUrl: "" });
  assert.equal(legacyLocation.logoBackgroundColor, location.logoBackgroundColor);
  assert.equal(getVendorLogoBackgroundColor(legacyLocation), location.logoBackgroundColor);
  assert.equal(resolveVendorProfileMedia({ ...location, logoUrl: "" }, { ...business, logoUrl: "" }).logoBackgroundColor, "");
});

test("Customer ticket and queue media render explicit alpha without changing legacy fallback", () => {
  const media = (theme, variant = "pass") => renderToStaticMarkup(
    React.createElement(BusinessMedia, { theme, name: "Test vendor", variant }),
  );
  const transparent = media({ logoUrl: "/business.png", logoFit: "contain", logoBackgroundColor: "#00000000" });
  assert.match(transparent, /data-vendor-logo="true" data-logo-fit="contain" style="background-color:#00000000"/);
  assert.match(media({ logoUrl: "/location.png", logoFit: "cover", logoBackgroundColor: "#AABBCC88" }, "join"), /data-vendor-logo="true" data-logo-fit="cover" style="background-color:#AABBCC88"/);
  assert.doesNotMatch(media({ logoUrl: "/legacy.png", logoFit: "contain", logoBackgroundColor: "" }), /background-color:/);
  assert.doesNotMatch(media({ logoUrl: "", logoFit: "contain", logoBackgroundColor: "#AABBCCDD" }), /background-color:/);
});

test("ticket keeps the shared media component's load-error fallback", () => {
  const media = fs.readFileSync(path.resolve(__dirname, "../src/customer/components/details/BusinessMedia.tsx"), "utf8");
  assert.match(ticketPage, /<BusinessMedia theme=\{theme\} name=\{m\.businessName\}/);
  assert.match(media, /onError=\{\(\) => setFailedLogo\(logo\)\}/);
  assert.match(media, /src=\{failedLogo === logo \? defaultLogo : logo\}/);
  assert.match(media, /onError=\{\(\) => setFailedCover\(cover\)\}/);
  assert.match(media, /src=\{failedCover === cover \? fallback : cover\}/);
});

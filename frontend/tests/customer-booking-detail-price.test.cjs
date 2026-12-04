const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
require("tsx/cjs");
require.extensions[".css"] = () => {};
const React = require("react");
global.React = React;
const { renderToStaticMarkup } = require("react-dom/server");
const { MemoryRouter } = require("react-router-dom");
const { AuthProvider } = require("../src/context/AuthContext.tsx");
const { CustomerSubmittedBookingView } = require("../src/customer/components/booking/CustomerSubmittedBookingView.tsx");
for (const extension of [".svg", ".png", ".jpg", ".webp"]) {
  require.extensions[extension] = module => { module.exports = "/test-asset"; };
}
const { BookingDetailsView } = require("../src/customer/pages/CustomerBookingDetailsViewPage.tsx");

const detailsSource = fs.readFileSync(path.resolve(__dirname, "../src/customer/pages/CustomerBookingDetailsViewPage.tsx"), "utf8");
const submittedSource = fs.readFileSync(path.resolve(__dirname, "../src/customer/components/booking/CustomerSubmittedBookingView.tsx"), "utf8");
function loadHelpers(source, startMarker, endMarker, names) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing helper start: ${startMarker}`);
  assert.notEqual(end, -1, `missing helper end: ${endMarker}`);
  const module = { exports: {} };
  const declarations = source.slice(start, end)
    .replaceAll("export function", "function")
    .replace(/lines: Array<\{[^}]+\}>/g, "lines")
    .replaceAll(": number", "")
    .replaceAll(": unknown", "")
    .replaceAll(": string", "");
  new Function("module", `${declarations}\nmodule.exports = { ${names.join(", ")} };`)(module);
  return module.exports;
}
const details = loadHelpers(detailsSource, "const money =", "\nexport function BookingDetailsView", [
  "formatKnownBookingPrice", "formatPersistedBookingLinesTotal", "formatManualPaymentAmount",
]);
const submitted = loadHelpers(submittedSource, "const pendingPriceLabel =", "\nfunction SubmittedServiceThumbnail", [
  "formatSubmittedBookingPrice", "formatSubmittedBookingLinesTotal", "formatSubmittedManualPaymentAmount",
]);
const courtSelection = { contractVersion: 4, scheduledStartAt: "2026-12-01T10:00:00Z", scheduledEndAt: "2026-12-01T13:00:00Z", warning: null, amountPendingConfirmation: true, services: [{
  name: "Court booking", resources: [{ name: "Court 1", quantity: 1, durationCount: 3, durationMinutes: 180, extras: [{ name: "Paddle rental", quantity: 1, durationCount: 1, durationMinutes: 60 }] }, { name: "Court 2", quantity: 1, durationCount: 3, durationMinutes: 180, extras: [] }],
} ] };
function renderSubmittedBooking({ persistedLine, selectionContractVersion, resourceSelection = { services: [] }, executionMode = "parallel" }) {
  const booking = {
    id: "booking-1", reference: "GP-1", tenantName: "Vendor", tenantSlug: "vendor",
    locationName: "Main location", locationSlug: "main", status: "pending", paymentStatus: "unpaid",
    scheduledStartAt: "2026-12-01T10:00:00Z", scheduledEndAt: "2026-12-01T11:00:00Z",
    serviceName: "Court booking", servicePriceAmountCents: 45000, serviceCurrency: "PHP",
    bookingQuantity: 1, selectionContractVersion, resourceSelection, executionMode, bundleItems: persistedLine ? [{
      id: "line-1", serviceName: "Court booking", bookingQuantity: 1,
      scheduledStartAt: "2026-12-01T10:00:00Z", scheduledEndAt: "2026-12-01T11:00:00Z",
      priceAmountCents: 45000, currency: "PHP", imageUrl: undefined,
    }] : [],
  };
  const model = { booking, backToVendorPath: "/vendors/vendor", vendorDecision: null, requiresPaymentProof: false };
  const originalError = console.error;
  console.error = (...args) => {
    if (!String(args[0]).includes("useLayoutEffect does nothing on the server")) originalError(...args);
  };
  try {
    return renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(AuthProvider, { publicOnly: true },
        React.createElement(CustomerSubmittedBookingView, { model }))));
  } finally {
    console.error = originalError;
  }
}
function renderAccountBookingDetail({ priceAmountCents, persistedLine = false, resourceSelection = { services: [] }, selectionContractVersion, executionMode = "parallel" }) {
  const booking = {
    id: "booking-2", reference: "GP-2", tenantSlug: "vendor", tenantName: "Vendor",
    locationSlug: "main", locationName: "Main location", status: "pending", paymentStatus: "unpaid",
    scheduledStartAt: "2026-12-01T10:00:00Z", scheduledEndAt: "2026-12-01T11:00:00Z",
    fulfillmentOutcomeReason: "", expirationReason: "", paymentProof: null,
    serviceManualPaymentRequired: false, resourceSelection, selectionContractVersion, executionMode, bundleItems: persistedLine ? [{
      serviceName: "Court booking", serviceSlug: "court-booking", bookingQuantity: 1,
      scheduledStartAt: "2026-12-01T10:00:00Z", scheduledEndAt: "2026-12-01T11:00:00Z",
      priceAmountCents: 45000, currency: "PHP",
    }] : [],
    customerName: "Customer", customerEmail: "customer@example.test", customerPhone: "",
  };
  const service = {
    serviceName: "Court booking", serviceSlug: "court-booking", bookingQuantity: 1,
    scheduledStartAt: booking.scheduledStartAt, scheduledEndAt: booking.scheduledEndAt,
    priceAmountCents, currency: "PHP", imageUrl: "",
  };
  const noop = () => {};
  const model = {
    booking, error: "", linkedQueuePath: "", vendorTheme: null, services: [service],
    totalBookingHoursLabel: "1 hour", bookingTotalFeeDisplay: "Vendor will confirm the price",
    isGroupFundedBooking: false, proofSubmissionAllowed: false, proofViewBusy: false,
    handleViewPaymentProof: noop, refresh: noop, cancellationAllowed: false,
    customerArrivalAvailable: false, busy: false, proofBusy: false, arrivalBusy: false,
    checkInActionLabel: "Check in unavailable", markArrival: noop,
    ratingSubmitted: false, ratingStars: 0, ratingComment: "", submitVendorRating: noop,
    setRatingStars: noop, setRatingComment: noop, setCancelModalOpen: noop,
    proofModalOpen: false, setProofModalOpen: noop, proofAccessUrl: "",
    cancelModalOpen: false, handleCancel: noop, reason: "", setReason: noop,
    paymentReference: "", setPaymentReference: noop, paymentProofFile: null,
    setPaymentProofFile: noop, handleSubmitPaymentProof: noop,
  };
  const originalError = console.error;
  console.error = (...args) => {
    if (!String(args[0]).includes("useLayoutEffect does nothing on the server")) originalError(...args);
  };
  try {
    return renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(BookingDetailsView, { model })));
  } finally {
    console.error = originalError;
  }
}

test("booking detail formats only persisted resource-service prices", () => {
  const persistedCourtLine = { priceAmountCents: 45000, currency: "PHP" };
  assert.equal(details.formatKnownBookingPrice(persistedCourtLine.priceAmountCents, persistedCourtLine.currency), "₱450.00");
  assert.equal(details.formatPersistedBookingLinesTotal([persistedCourtLine]), "₱450.00");
  assert.equal(submitted.formatSubmittedBookingLinesTotal([persistedCourtLine]), "₱450.00");
  // A single persisted line remains ₱450 even when selections include two
  // courts and multiple duration counts: neither gets multiplied in the UI.
  assert.equal(submitted.formatSubmittedBookingLinesTotal([persistedCourtLine]), "₱450.00");
  assert.match(detailsSource, /export function formatKnownBookingPrice\(cents: unknown, currency = "PHP"\)[\s\S]*?Number\.isSafeInteger\(cents\)[\s\S]*?money\(cents, currency\)/);
  assert.match(detailsSource, /export function formatPersistedBookingLinesTotal[\s\S]*?lines\.reduce\(\(total, line\) => total \+ \(line\.priceAmountCents \?\? 0\), 0\)/);
  assert.match(submittedSource, /export function formatSubmittedBookingLinesTotal[\s\S]*?lines\.reduce\(\(total, line\) => total \+ \(line\.priceAmountCents \?\? 0\), 0\)/);
  assert.match(detailsSource, /formatKnownBookingPrice\(s\.priceAmountCents, s\.currency\)/);
  assert.match(submittedSource, /formatSubmittedBookingPrice\(line\.priceAmountCents,line\.currency \|\| "PHP"\)/);
  // A single persisted line remains ₱450 even when selections include two
  // courts and multiple duration counts: neither gets multiplied in the UI.
  assert.match(detailsSource, /b\.bundleItems\?\.length[\s\S]*?formatPersistedBookingLinesTotal\(m\.services\)/);
  assert.match(submittedSource, /b\.bundleItems\?\.length[\s\S]*?formatSubmittedBookingLinesTotal\(b\.bundleItems\)/);
});

test("booking detail keeps unknown or invalid persisted prices pending", () => {
  for (const amount of [null, undefined, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(details.formatKnownBookingPrice(amount, "PHP"), "Vendor will confirm the price");
    assert.equal(submitted.formatSubmittedBookingPrice(amount, "PHP"), "Vendor will confirm the price");
    assert.equal(details.formatPersistedBookingLinesTotal([{ priceAmountCents: amount, currency: "PHP" }]), "Vendor will confirm the price");
    assert.equal(submitted.formatSubmittedBookingLinesTotal([{ priceAmountCents: amount, currency: "PHP" }]), "Vendor will confirm the price");
  }
  assert.equal(details.formatKnownBookingPrice(0, "PHP"), "₱0.00");
  assert.match(detailsSource, /typeof cents !== "number" \|\| !Number\.isSafeInteger\(cents\) \|\| cents < 0[\s\S]*?return pendingPriceLabel/);
  assert.match(submittedSource, /typeof cents !== "number" \|\| !Number\.isSafeInteger\(cents\) \|\| cents < 0\) return pendingPriceLabel/);
  assert.match(detailsSource, /lines\.some\(line => line\.currency !== currency\)/);
  assert.match(submittedSource, /lines\.some\(line => \(line\.currency \|\| "PHP"\) !== currency\)/);
});

test("submitted V4 POST state uses its persisted bundle price before resource details load", () => {
  const submitted = renderSubmittedBooking({ persistedLine: true, selectionContractVersion: 4, resourceSelection: null });
  assert.match(submitted, /₱450\.00/);
  assert.doesNotMatch(submitted, /Vendor will confirm the price/);

  const missingLine = renderSubmittedBooking({ persistedLine: false, selectionContractVersion: 4, resourceSelection: null });
  assert.match(missingLine, /Vendor will confirm the price/);
  assert.doesNotMatch(missingLine, /₱450\.00/);
});

test("V4 marker with no selection details or bundle lines never fabricates a legacy price", () => {
  const submitted = renderSubmittedBooking({ persistedLine: false, selectionContractVersion: 4, resourceSelection: null });
  assert.match(submitted, /Vendor will confirm the price/);
  assert.doesNotMatch(submitted, /₱450\.00/);

  const accountDetail = renderAccountBookingDetail({ priceAmountCents: null, resourceSelection: null, selectionContractVersion: 4 });
  assert.match(accountDetail, /Vendor will confirm the price/);
  assert.doesNotMatch(accountDetail, /₱450\.00/);
});

test("booking details show selected courts, quantities, durations and only authoritative parallel intervals", () => {
  const submitted = renderSubmittedBooking({ persistedLine: true, selectionContractVersion: 4, resourceSelection: courtSelection });
  assert.match(submitted, /Selected details/);
  assert.match(submitted, /Court 1/);
  assert.match(submitted, /Court 2/);
  assert.match(submitted, /1 selected · 3 hours/);
  assert.match(submitted, /Paddle rental · 1 selected · 1 hour/);
  assert.match(submitted, /Scheduled:/);

  const sequential = renderSubmittedBooking({ persistedLine: true, selectionContractVersion: 4, resourceSelection: courtSelection, executionMode: "sequential" });
  assert.doesNotMatch(sequential, /Scheduled:/);

  const accountDetail = renderAccountBookingDetail({ priceAmountCents: 45000, persistedLine: true, resourceSelection: courtSelection });
  assert.match(accountDetail, /Court 1/);
  assert.match(accountDetail, /Court 2/);
  assert.match(accountDetail, /3 hours/);
  assert.match(accountDetail, /Scheduled:/);
  assert.match(submittedSource, /className="customer-service-preview customer-payment-qr"/);
  assert.match(detailsSource, /className="customer-service-preview customer-payment-qr"/);
});

test("V4 views require persisted bundle lines for the total and render known line prices", () => {
  assert.match(detailsSource, /b\.resourceSelection[\s\S]*?b\.bundleItems\?\.length[\s\S]*?formatPersistedBookingLinesTotal\(m\.services\)/);
  assert.match(detailsSource, /formatKnownBookingPrice\(s\.priceAmountCents, s\.currency\)/);
  assert.match(submittedSource, /b\.resourceSelection[\s\S]*?b\.bundleItems\?\.length[\s\S]*?formatSubmittedBookingLinesTotal\(b\.bundleItems\)/);
  assert.match(submittedSource, /formatSubmittedBookingPrice\(line\.priceAmountCents,line\.currency \|\| "PHP"\)/);
  assert.doesNotMatch(detailsSource, /b\.resourceSelection\s*\?\s*"Amount confirmed by vendor"/);
  assert.doesNotMatch(submittedSource, /b\.resourceSelection\s*\?\s*"Amount confirmed by vendor"/);
});

test("V4 marker remains authoritative without selection details or persisted bundle lines", () => {
  const modelSource = fs.readFileSync(path.resolve(__dirname, "../src/pages/CustomerBookingDetailPage.tsx"), "utf8");
  assert.match(modelSource, /const isV4Booking = booking\.selectionContractVersion === 4 \|\| Boolean\(booking\.resourceSelection\)/);
  assert.match(modelSource, /priceAmountCents: isV4Booking\s*\?\s*null\s*:\s*Number\(booking\.servicePriceAmountCents \|\| 0\) \* Number\(booking\.bookingQuantity \|\| 1\)/);
  assert.match(modelSource, /const bookingTotalFeeDisplay = isV4Booking\s*\?\s*"Amount confirmed by vendor"/);
  assert.match(detailsSource, /const isV4Booking = b\.selectionContractVersion === 4 \|\| Boolean\(b\.resourceSelection\)/);
  assert.match(detailsSource, /const bookingTotalDisplay = isV4Booking[\s\S]*?b\.bundleItems\?\.length[\s\S]*?formatPersistedBookingLinesTotal\(m\.services\)/);
  assert.match(submittedSource, /const isV4Booking = b\.selectionContractVersion === 4 \|\| Boolean\(b\.resourceSelection\)/);
  assert.match(submittedSource, /priceAmountCents:isV4Booking \? null : b\.servicePriceAmountCents/);
  assert.match(detailsSource, /formatKnownBookingPrice\(s\.priceAmountCents, s\.currency\)/);
  assert.match(submittedSource, /formatSubmittedBookingPrice\(line\.priceAmountCents,line\.currency \|\| "PHP"\)/);
  assert.equal(details.formatKnownBookingPrice(null, "PHP"), "Vendor will confirm the price");
  assert.equal(submitted.formatSubmittedBookingPrice(null, "PHP"), "Vendor will confirm the price");
  const rendered = renderSubmittedBooking({ persistedLine: false });
  assert.match(rendered, /Vendor will confirm the price/);
  assert.doesNotMatch(rendered, /₱450\.00/);
  const accountRendered = renderAccountBookingDetail({ priceAmountCents: null, selectionContractVersion: 4, resourceSelection: null });
  assert.match(accountRendered, /Vendor will confirm the price/);
  assert.doesNotMatch(accountRendered, /₱450\.00/);
});

test("V4 detail renders its persisted ₱450 service line", () => {
  const rendered = renderSubmittedBooking({ persistedLine: true });
  assert.match(rendered, /₱450\.00/);
  assert.doesNotMatch(rendered, /Vendor will confirm the price/);
  const accountRendered = renderAccountBookingDetail({ priceAmountCents: 45000, persistedLine: true });
  assert.match(accountRendered, /₱450\.00/);
  assert.doesNotMatch(accountRendered, /Vendor will confirm the price/);
});

test("manual payment amount is displayed when known and remains pending when absent", () => {
  assert.equal(details.formatManualPaymentAmount(45000, "PHP"), "₱450.00");
  assert.equal(submitted.formatSubmittedManualPaymentAmount(45000, "PHP"), "₱450.00");
  assert.equal(details.formatManualPaymentAmount(null, "PHP"), "Confirm the amount with the vendor before paying.");
  assert.equal(submitted.formatSubmittedManualPaymentAmount(undefined, "PHP"), "Confirm the amount with the vendor");
  assert.match(detailsSource, /export function formatManualPaymentAmount\(amountCents: unknown, currency = "PHP"\)[\s\S]*?return "Confirm the amount with the vendor before paying\."/);
  assert.match(submittedSource, /export function formatSubmittedManualPaymentAmount\(amountCents: unknown, currency = "PHP"\)[\s\S]*?return "Confirm the amount with the vendor"/);
  assert.match(detailsSource, /formatManualPaymentAmount\([\s\S]*?b\.manualPaymentDestination\.amountCents/);
  assert.match(submittedSource, /formatSubmittedManualPaymentAmount\(destination\.amountCents, destination\.currency\)/);
});

require('tsx/cjs');
require.extensions['.css'] = () => {};
for (const extension of ['.svg', '.png']) require.extensions[extension] = (module, filename) => { module.exports = filename; };

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter } = require('react-router-dom');
const { BookingDetailsView } = require('../src/customer/pages/CustomerBookingDetailsViewPage.tsx');
const { TicketView } = require('../src/customer/pages/CustomerTicketDetailsPage.tsx');

const source = fs.readFileSync(path.join(__dirname, '../src/pages/CustomerBookingDetailPage.tsx'), 'utf8');
const ast = ts.createSourceFile('CustomerBookingDetailPage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const names = new Set(['parseOwnedBookingStreamDetail', 'isCustomerVisitReviewStatus', 'parseOwnedBookingStreamResponse']);
const declarations = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text));
assert.equal(declarations.length, names.size);
const js = ts.transpileModule(declarations.map(node => node.getText(ast)).join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const box = { exports: {} };
vm.runInNewContext(js, box);
const parse = box.exports.parseOwnedBookingStreamResponse;

const review = { id: 17, stars: 4, comment: 'Good visit', created_at: '2026-12-04T02:00:00Z', vendor_reply: 'Thank you' };
const expected = { id: '42', tenantId: '2', locationId: '3', tenantSlug: 'vendor', locationSlug: 'main', reference: 'BKG-42' };
const booking = { ...expected, customerEmail: 'customer@example.test', status: 'completed', updatedAt: '2026-12-04T01:00:00Z' };

test('owner booking stream accepts a review-only update and rejects mismatched or malformed snapshots', () => {
  const status = { eligible: true, rating: review };
  assert.deepEqual(JSON.parse(JSON.stringify(parse(JSON.stringify({ booking, ratingStatus: status }), expected))), { booking, ratingStatus: status });
  assert.equal(parse(JSON.stringify({ booking: { ...booking, id: 'foreign' }, ratingStatus: status }), expected), null);
  assert.equal(parse(JSON.stringify({ booking, ratingStatus: { eligible: true, rating: { ...review, stars: 9 } } }), expected), null);
  assert.equal(parse(JSON.stringify({ booking }), expected), null);
});

function render(component) {
  const original = console.error;
  console.error = (...args) => { if (!String(args[0]).includes('useLayoutEffect does nothing')) original(...args); };
  try { return renderToStaticMarkup(React.createElement(MemoryRouter, null, component)); }
  finally { console.error = original; }
}

function bookingModel(ratingStatus) {
  const noop = () => {};
  return {
    booking: { ...booking, tenantName: 'Vendor', locationName: 'Main', paymentStatus: 'paid',
      scheduledStartAt: '2026-12-04T00:00:00Z', scheduledEndAt: '2026-12-04T01:00:00Z',
      serviceManualPaymentRequired: false, paymentProof: null, bundleItems: [], customerName: 'Customer', customerPhone: '' },
    ratingStatus, vendorProfile: null, vendorTheme: null, error: '', busy: false, proofBusy: false,
    arrivalBusy: false, proofViewBusy: false, cancellationAllowed: false, proofSubmissionAllowed: false,
    isGroupFundedBooking: false, linkedQueuePath: '', checkInActionLabel: 'Check in unavailable',
    customerArrivalAvailable: false, linkedQueueStatus: null, totalBookingHoursLabel: '1 hour',
    bookingTotalFeeDisplay: '₱100', services: [], reason: '', setReason: noop, cancelModalOpen: false,
    setCancelModalOpen: noop, handleCancel: noop, paymentReference: '', setPaymentReference: noop,
    paymentProofFile: null, setPaymentProofFile: noop, handleSubmitPaymentProof: noop,
    proofModalOpen: false, setProofModalOpen: noop, proofAccessUrl: '', handleViewPaymentProof: noop,
    markArrival: noop, refresh: noop, ratingStars: 0, setRatingStars: noop,
    ratingComment: '', setRatingComment: noop, submitVendorRating: noop,
  };
}

test('booking detail shows persisted review and no submission form after reload', () => {
  const html = render(React.createElement(BookingDetailsView, { model: bookingModel({ eligible: true, rating: review }) }));
  assert.match(html, /Your submitted review/);
  assert.match(html, /4 out of 5 stars/);
  assert.match(html, /Good visit/);
  assert.match(html, /Vendor reply:<\/strong> Thank you/);
  assert.doesNotMatch(html, /Submit review/);
  const eligible = render(React.createElement(BookingDetailsView, { model: bookingModel({ eligible: true, rating: null }) }));
  assert.match(eligible, /Submit review/);
  const ineligible = render(React.createElement(BookingDetailsView, { model: bookingModel({ eligible: false, rating: null }) }));
  assert.doesNotMatch(ineligible, /Submit review/);
});

function ticketModel(customerAuthenticated, ticket = {}) {
  return {
    snapshot: { focusTicket: { id: 'ticket-1', ticketNumber: 'A1', customerName: 'Customer', lookupCode: 'LOOKUP', status: 'served', ...ticket },
      stats: { waitingCount: 0 }, tenant: { name: 'Vendor' }, location: { name: 'Main' } },
    error: '', businessName: 'Vendor', locationName: 'Main', backLink: '/queue',
    vendorDetailsPath: '/vendors/vendor', joinPath: '/join/vendor', canJoinAgain: false,
    canCancelTicket: false, queueState: { label: 'Open', message: '' }, queueRatingComment: '',
    queueRatingStars: 0, queueRatingOpen: false, queueRatingSubmitting: false,
    queueRatingStatus: { eligible: true, rating: review }, customerAuthenticated,
    ticketBarcode: React.createElement('span', null, 'Arrival barcode'),
    setQueueRatingOpen() {}, setCancelConfirmOpen() {},
  };
}

test('served owner ticket offers one submitted-review action while guest cannot view it', () => {
  const owner = render(React.createElement(TicketView, { model: ticketModel(true) }));
  assert.equal((owner.match(/View submitted review/g) || []).length, 1);
  assert.doesNotMatch(owner, />Rate vendor</);
  const guest = render(React.createElement(TicketView, { model: ticketModel(false) }));
  assert.doesNotMatch(guest, /View submitted review/);
  const completed = render(React.createElement(TicketView, { model: ticketModel(true, { status: 'called', serviceOutcome: 'completed' }) }));
  assert.equal((completed.match(/View submitted review/g) || []).length, 1);
});

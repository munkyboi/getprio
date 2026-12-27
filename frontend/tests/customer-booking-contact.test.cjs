require('tsx/cjs');
require.extensions['.css'] = () => {};
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { CustomerBookingAccountContact, getBookingContactFields } = require('../src/customer/components/booking/CustomerBookingView.tsx');

const render = contact => renderToStaticMarkup(React.createElement(CustomerBookingAccountContact, { contact }));

test('signed-in contact is selectable text with accessible email and formatted mobile', () => {
  const contact = { name: 'Sample Customer', email: 'test@example.test', phone: '09170000000' };
  assert.deepEqual(getBookingContactFields(contact), { name: false, email: false, phone: false });
  const html = render(contact);
  assert.match(html, /Sample Customer/);
  assert.match(html, /test@example\.test/);
  assert.match(html, /\(0917\) 000-0000/);
  assert.match(html, /aria-hidden="true"/);
  assert.match(html, /Email: /);
  assert.match(html, /Mobile: /);
  assert.doesNotMatch(html, /<input/);
});

test('blank optional mobile is omitted and required missing fields remain editable', () => {
  const contact = { name: '', email: 'test@example.test', phone: '' };
  assert.deepEqual(getBookingContactFields(contact), { name: true, email: false, phone: false });
  assert.doesNotMatch(render(contact), /Mobile: /);
  assert.equal(render({ name: '', email: '', phone: '' }), '');
  assert.deepEqual(getBookingContactFields({ name: 'Sample', email: ' ', phone: '' }), { name: false, email: true, phone: false });
});

test('guests retain all contact inputs and account contact is inside the collapsed summary', () => {
  assert.deepEqual(getBookingContactFields(null), { name: true, email: true, phone: true });
  const source = fs.readFileSync(path.join(__dirname, '../src/customer/components/booking/CustomerBookingView.tsx'), 'utf8');
  const notes = source.indexOf('htmlFor="booking-notes"');
  const summary = source.indexOf('<Collapsible className="customer-booking-summary"');
  const content = source.indexOf('<CollapsibleContent', summary);
  const contact = source.indexOf('<CustomerBookingAccountContact contact=', content);
  const end = source.indexOf('</CollapsibleContent>', content);
  assert.ok(notes >= 0 && summary > notes && content > summary && contact > content && end > contact);
  for (const field of ['name', 'email', 'phone']) assert.ok(source.indexOf('id="booking-customer-' + field + '"') < notes);
});

test('submitted contact matches displayed account data and preserves legacy editable values', () => {
  const { resolveBookingContact } = require('../src/pages/BookingRequestPage.tsx');
  const form = { customerName: 'Entered', customerEmail: 'entered@example.test', customerPhone: '09170000000' };
  const account = { name: 'Account', email: 'account@example.test', phone: '' };
  assert.deepEqual(resolveBookingContact(true, account, form), {
    customerName: 'Account', customerEmail: 'account@example.test', customerPhone: ''
  });
  assert.deepEqual(resolveBookingContact(true, { name: '', email: ' ', phone: '' }, form), {
    customerName: 'Entered', customerEmail: 'entered@example.test', customerPhone: ''
  });
  assert.deepEqual(resolveBookingContact(false, account, form), form);
  assert.deepEqual(resolveBookingContact(true, null, form), form);
});

test('summary lists services semantically with the supplied quote or quantity', () => {
  const { CustomerBookingSummaryServices, getResourceQuoteRowAmountLabel } = require('../src/customer/components/booking/CustomerBookingView.tsx');
  const quoted = getResourceQuoteRowAmountLabel(90000, 'PHP', 'ready');
  const pending = getResourceQuoteRowAmountLabel(null, 'PHP', 'loading');
  const html = renderToStaticMarkup(React.createElement(CustomerBookingSummaryServices, {
    rows: [{ key: 'a', name: 'Service A', detail: quoted }, { key: 'b', name: 'Service B', detail: pending }]
  }));
  assert.match(html, /<ul role="list"><li><span>Service A<\/span><span>[^<]*900\.00<\/span><\/li><li><span>Service B<\/span><span>Calculating…<\/span><\/li><\/ul>/);
  assert.equal(getResourceQuoteRowAmountLabel(null, 'PHP', 'error'), 'Price unavailable');
  assert.equal(renderToStaticMarkup(React.createElement(CustomerBookingSummaryServices, { rows: [] })), '');
  const ordinary = renderToStaticMarkup(React.createElement(CustomerBookingSummaryServices, {
    rows: [{ key: 'a', name: 'Service A', detail: '2 units' }]
  }));
  assert.match(ordinary, /<span>2 units<\/span>/);
});

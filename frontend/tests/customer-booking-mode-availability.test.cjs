require('tsx/cjs');
require.extensions['.css'] = () => {};
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { CustomerResourceSchedulingOptions } = require('../src/customer/components/booking/CustomerBookingView.tsx');

function renderOptions(overrides = {}) {
  return renderToStaticMarkup(React.createElement(CustomerResourceSchedulingOptions, {
    selectedServiceCount: 2,
    executionMode: 'parallel',
    visitDurationMinutes: 30,
    selectionIncomplete: true,
    locked: false,
    onChange() {},
    ...overrides,
  }));
}

test('two services show the scheduling choice while the second awaits its member', () => {
  const html = renderOptions();
  assert.match(html, /How would you like to schedule your visit\?/);
  assert.match(html, /Back-to-back/);
  assert.match(html, /In parallel/);
  assert.doesNotMatch(html, /30 minutes total/, 'partial selections must not imply a final visit length');
});

test('scheduling options remain available before and after selecting services', () => {
  for (const count of [0, 1, 2]) {
    const html = renderOptions({ selectedServiceCount: count, selectionIncomplete: false, visitDurationMinutes: count ? 30 : 0, executionMode: 'sequential' });
    assert.match(html, /How would you like to schedule your visit\?/);
    assert.match(html, /In parallel/);
    assert.match(html, /Back-to-back/);
    if (count < 2) assert.doesNotMatch(html, /minutes? total/);
    else assert.match(html, /30 minutes total · Back-to-back/);
  }
});

test('scheduling controls precede service choices after the booking type', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../src/customer/components/booking/CustomerBookingView.tsx'), 'utf8');
  const tabs = source.indexOf('<TabsList className="customer-booking-type');
  const resourceOptions = source.indexOf('<CustomerResourceSchedulingOptions selectedServiceCount=');
  const ordinaryHeading = source.indexOf('<h2>How would you like to schedule your visit?</h2>', resourceOptions);
  const content = source.indexOf('<TabsContent value={m.resourceBooking');
  const services = source.indexOf('<section className="customer-booking-services">');
  assert.ok(tabs >= 0 && resourceOptions > tabs && ordinaryHeading > resourceOptions && content > ordinaryHeading && services > content);
  assert.match(source.slice(resourceOptions, content), /m\.changeResourceExecutionMode/);
  assert.match(source.slice(resourceOptions, content), /m\.changeExecutionMode/);
});

test('completed selections show the selected execution mode and visit length', () => {
  const html = renderOptions({ executionMode: 'sequential', visitDurationMinutes: 90, selectionIncomplete: false });
  assert.match(html, /90 minutes total · Back-to-back/);
});

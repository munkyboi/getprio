require('tsx/cjs');
require.extensions['.css'] = () => {};
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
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
  assert.match(html, /How should these services be scheduled\?/);
  assert.match(html, /Back-to-back/);
  assert.match(html, /In parallel/);
  assert.doesNotMatch(html, /30 minutes total/, 'partial selections must not imply a final visit length');
});

test('a single service keeps its existing layout even when it has multiple members', () => {
  assert.equal(renderOptions({ selectedServiceCount: 1, selectionIncomplete: false }), '');
  assert.equal(renderOptions({ selectedServiceCount: 0 }), '');
});

test('completed selections show the selected execution mode and visit length', () => {
  const html = renderOptions({ executionMode: 'sequential', visitDurationMinutes: 90, selectionIncomplete: false });
  assert.match(html, /90 minutes total · Back-to-back/);
});

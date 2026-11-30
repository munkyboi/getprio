require('tsx/cjs');
require.extensions['.css'] = () => {};
for (const extension of ['.svg', '.png']) require.extensions[extension] = (module, filename) => { module.exports = filename; };

const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { CustomerArrivalCode } = require('../src/customer/components/CustomerFallbackPresentations.tsx');

const render = (overrides = {}) => renderToStaticMarkup(React.createElement(CustomerArrivalCode, {
  value: 'QB' + 'A'.repeat(32),
  remainingSeconds: 24,
  loading: false,
  error: '',
  graphic: React.createElement('div', { className: 'ticket-page-arrival-qr' }, React.createElement('img', { alt: 'Current arrival QR code' })),
  onRetry() {},
  ...overrides,
}));

test('arrival pass keeps the current QR, full code, and refresh countdown together', () => {
  const html = render();
  assert.match(html, /customer-arrival-pass/);
  assert.match(html, /Current arrival QR code/);
  assert.match(html, /QB[A]{32}/);
  assert.match(html, /Refreshes in 24s/);
  assert.match(html, /customer-arrival-pass-code/);
});

test('arrival pass retains loading and retry states without stale QR', () => {
  const loading = render({ value: '', loading: true });
  assert.match(loading, /Loading arrival QR code/);
  assert.doesNotMatch(loading, /Current arrival QR code/);
  const failed = render({ value: '', error: 'Code unavailable' });
  assert.match(failed, /Code unavailable/);
  assert.match(failed, /Retry QR code/);
});

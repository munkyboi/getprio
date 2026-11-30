require('tsx/cjs');
require.extensions['.css'] = () => {};
for (const extension of ['.svg', '.png']) require.extensions[extension] = (module, filename) => { module.exports = filename; };

const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { CustomerArrivalCode } = require('../src/customer/components/CustomerFallbackPresentations.tsx');

const render = (remainingSeconds, overrides = {}) => renderToStaticMarkup(React.createElement(CustomerArrivalCode, {
  value: 'QB' + 'A'.repeat(32),
  remainingSeconds,
  loading: false,
  error: '',
  graphic: React.createElement('img', { alt: 'Current arrival QR code' }),
  onRetry() {},
  ...overrides,
}));

test('manual-entry guidance appears at 30 seconds while the current pass remains scannable', () => {
  assert.doesNotMatch(render(31), /Entering the code by hand/);
  for (const seconds of [30, 1]) {
    const html = render(seconds);
    assert.match(html, /Entering the code by hand\? Wait for the next refresh/);
    assert.match(html, /Current arrival QR code/);
    assert.match(html, /QB[A]{32}/);
    assert.match(html, new RegExp(`Refreshes in ${seconds}s`));
    assert.match(html, /role="status"/);
  }
});

test('loading and error states do not show manual-entry guidance or a stale pass', () => {
  const loading = render(0, { value: '', loading: true });
  assert.match(loading, /Loading arrival QR code/);
  assert.doesNotMatch(loading, /Entering the code by hand|Current arrival QR code/);
  const failed = render(0, { value: '', error: 'Code unavailable' });
  assert.match(failed, /Code unavailable/);
  assert.match(failed, /Retry QR code/);
  assert.doesNotMatch(failed, /Entering the code by hand|Current arrival QR code/);
});

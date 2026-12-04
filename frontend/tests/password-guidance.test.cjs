require('tsx/cjs');
require.extensions['.css'] = () => {};
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { passwordGuidance } = require('../src/utils/passwordGuidance.ts');
const { PasswordGuidance } = require('../src/components/PasswordGuidance.tsx');

test('password suggestions update without exposing or altering the input', () => {
  assert.equal(passwordGuidance('').score, 0);
  assert.deepEqual(passwordGuidance('abc').checks.map(item => item.met), [false, false, false, false]);
  assert.deepEqual(passwordGuidance('Example12!').checks.map(item => item.met), [true, true, true, true]);
  assert.equal(passwordGuidance('Example12!').score, 4);
  assert.equal(passwordGuidance('A12!').score, 1);
  const html = renderToStaticMarkup(React.createElement(PasswordGuidance, { id: 'password-help', value: 'Example12!', minimumEight: true }));
  assert.match(html, /id="password-help"/);
  assert.match(html, /Password strength/);
  assert.match(html, /Strong/);
  assert.match(html, /At least 8 characters are required/);
  assert.match(html, /For a stronger password, consider/);
  assert.doesNotMatch(html, /Example12!/);
});

test('advisory guidance does not claim unenforced requirements', () => {
  const html = renderToStaticMarkup(React.createElement(PasswordGuidance, { id: 'password-help', value: '' }));
  assert.match(html, /For a stronger password, consider/);
  assert.doesNotMatch(html, /At least 8 characters are required/);
  assert.match(html, /Not entered/);
});

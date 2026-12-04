require('tsx/cjs');
require.extensions['.css'] = () => {};
for (const extension of ['.svg', '.png']) require.extensions[extension] = (module, filename) => { module.exports = filename; };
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

// Presentation callbacks are invoked as ordinary functions by the controller.
// Hooks belong in their returned component, so calling either callback is safe.
test('Customer auth presentation callbacks return component boundaries without calling hooks', () => {
  const { CustomerLoginFallback, CustomerRegistrationFallback } = require('../src/customer/components/CustomerFallbackPresentations.tsx');
  const login = { resetToken: 'synthetic-only' };
  const registration = { form: {} };
  const loginElement = CustomerLoginFallback(login);
  const registrationElement = CustomerRegistrationFallback(registration);
  assert.equal(React.isValidElement(loginElement), true);
  assert.equal(React.isValidElement(registrationElement), true);
  assert.equal(loginElement.props.model, login);
  assert.equal(registrationElement.props.model, registration);
});

test('legacy customer registration uses a registry input group and links hints and errors', () => {
  const { LegacyRegistrationPassword } = require('../src/pages/RegisterCustomerPage.tsx');
  const form = { watch: () => 'A12!', register: () => ({ name: 'password', onChange: () => {}, onBlur: () => {}, ref: () => {} }), formState: { errors: { password: { message: 'Use at least 8 characters.' } } } };
  const html = renderToStaticMarkup(React.createElement(LegacyRegistrationPassword, { form }));
  assert.match(html, /data-slot="input-group"/);
  assert.match(html, /type="password"/);
  assert.match(html, /autocomplete="new-password"/i);
  assert.match(html, /aria-label="Show password"/);
  assert.match(html, /aria-describedby="[^"]+-guidance [^"]+-error"/);
  assert.match(html, /Use at least 8 characters/);
});

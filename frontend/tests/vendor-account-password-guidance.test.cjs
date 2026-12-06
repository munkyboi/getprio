require('tsx/cjs');
require.extensions['.css'] = () => {};
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { ConfigurationPassword } = require('../src/vendor/AccountFields.tsx');
const { PasswordGuidance } = require('../src/components/PasswordGuidance.tsx');

test('vendor change-password controls expose advisory guidance and password-manager semantics', () => {
  const page = fs.readFileSync(require.resolve('../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const form = page.slice(page.indexOf('<form onSubmit={handlePasswordChange}>'), page.indexOf('</form>', page.indexOf('<form onSubmit={handlePasswordChange}>')));
  assert.match(form, /aria-describedby="vendor-new-password-guidance"/);
  assert.match(form, /<PasswordGuidance id="vendor-new-password-guidance" value=\{passwordForm.newPassword\}/);
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null,
    React.createElement(ConfigurationPassword, {label: 'Current password', name: 'currentPassword', autoComplete: 'current-password', value: '', onChange() {}}),
    React.createElement(ConfigurationPassword, {label: 'New password', name: 'newPassword', autoComplete: 'new-password', 'aria-describedby': 'vendor-new-password-guidance', value: '', onChange() {}}),
    React.createElement(PasswordGuidance, {id: 'vendor-new-password-guidance', value: ''}),
  ));
  assert.match(html, /autocomplete="current-password"/i);
  assert.match(html, /autocomplete="new-password"/i);
  assert.match(html, /aria-label="Show current password"/);
  assert.match(html, /aria-label="Show new password"/);
  assert.match(html, /aria-describedby="vendor-new-password-guidance"/);
  assert.match(html, /For a stronger password, consider/);
  assert.doesNotMatch(html, /At least 8 characters are required/);
});

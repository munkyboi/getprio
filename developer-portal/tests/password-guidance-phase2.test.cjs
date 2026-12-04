const { test } = require('node:test');
const assert = require('node:assert/strict');
require('tsx/cjs');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { DeveloperPasswordField } = require('../src/components/DeveloperPasswordField.tsx');
const { Progress } = require('../src/components/ui/progress.tsx');

test('Developer password field preserves form semantics and labels the visibility control', () => {
  const markup = renderToStaticMarkup(React.createElement(DeveloperPasswordField, {
    id: 'new-password', label: 'New password', name: 'newPassword', autoComplete: 'new-password',
    minLength: 6, maxLength: 32, required: true, 'aria-describedby': 'password-policy'
  }));
  assert.match(markup, /<label for="new-password">New password<\/label>/);
  assert.match(markup, /data-slot="input-group-control"/);
  assert.match(markup, /type="password"/);
  assert.match(markup, /autocomplete="new-password"/i);
  assert.match(markup, /aria-describedby="password-policy"/);
  assert.match(markup, /aria-label="Show new password"/);
  assert.match(markup, /aria-pressed="false"/);
});

test('registry progress exposes value and accessible strength text', () => {
  const markup = renderToStaticMarkup(React.createElement(Progress, { value: 75, 'aria-label': 'Password strength', 'aria-valuetext': 'Almost there' }));
  assert.match(markup, /role="progressbar"/);
  assert.match(markup, /aria-valuenow="75"/);
  assert.match(markup, /aria-valuetext="Almost there"/);
});

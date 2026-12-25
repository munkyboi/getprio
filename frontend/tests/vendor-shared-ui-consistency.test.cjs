process.env.TSX_TSCONFIG_PATH = require('node:path').resolve(__dirname, '../tsconfig.json');
require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { ConfigurationScope, ConfigurationSelect } = require('../src/vendor/ConfigurationUi.tsx');
function inputFor(disabled, busy) {
 const html = renderToStaticMarkup(React.createElement(ConfigurationScope, { busy }, React.createElement(ConfigurationSelect, { label: 'Service', value: 'one', data: [{ value: 'one', label: 'First' }], disabled, onChange() {} })));
 const input = html.match(/<input\b[^>]*role="combobox"[^>]*>/)?.[0];
 assert.ok(input, 'visible combobox input exists');
 return input;
}
test('configuration selector disables its visible input for explicit and inherited busy states', () => {
 assert.doesNotMatch(inputFor(false, false), /\sdisabled(?:=|\s|>)/);
 assert.match(inputFor(true, false), /\sdisabled(?:=|\s|>)/);
 assert.match(inputFor(false, true), /\sdisabled(?:=|\s|>)/);
});

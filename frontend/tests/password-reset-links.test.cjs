const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const page = fs.readFileSync(path.resolve(__dirname, '../src/pages/LoginPage.tsx'), 'utf8');
let readResetLink;
test.before(() => {
  const start = page.indexOf('export function readResetLink(');
  const end = page.indexOf('export function resolveVendorNextPath(', start);
  assert.ok(start >= 0 && end > start);
  const compiled = ts.transpileModule(page.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText;
  const context = { exports: {}, URL, URLSearchParams };
  vm.runInNewContext(compiled, context);
  ({ readResetLink } = context.exports);
});

test('Customer and Vendor reset links keep a safe return path while moving the token to memory', () => {
  const next = '/dashboard/queue?boardPairing=A#today';
  const url = new URL('https://vendor.example.test/login');
  url.searchParams.set('next', next);
  url.hash = 'resetToken=abc%2F123';
  const result = readResetLink(url.href);
  assert.equal(result.token, 'abc/123');
  assert.equal(result.cleanPath, `/login?next=${encodeURIComponent(next)}`);
  assert.equal(new URL(result.cleanPath, url.origin).searchParams.has('resetToken'), false);
});

test('previously emailed query links remain usable and are scrubbed without losing other state', () => {
  const result = readResetLink('https://app.example.test/login?resetToken=legacy%2Ftoken&next=%2Faccount%2Fdashboard#section=help');
  assert.equal(result.token, 'legacy/token');
  assert.equal(result.cleanPath, '/login?next=%2Faccount%2Fdashboard#section=help');
  const mixed = readResetLink('https://app.example.test/login?resetToken=old#resetToken=new&section=help');
  assert.equal(mixed.token, 'new');
  assert.equal(mixed.cleanPath, '/login#section=help');
});

test('OAuth callback state and ordinary login URLs are not treated as reset links', () => {
  for (const url of [
    'https://app.example.test/oauth/callback#next=%2Faccount%2Fdashboard',
    'https://vendor.example.test/login?next=%2Fdashboard'
  ]) {
    const result = readResetLink(url);
    assert.equal(result.token, '');
    assert.equal(result.cleanPath, null);
  }
  assert.match(page, /useLayoutEffect\([\s\S]*?history\.replaceState\(window\.history\.state, "", current\.cleanPath\)/);
});

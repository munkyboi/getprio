const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const page = fs.readFileSync(path.resolve(__dirname, '../src/DeveloperPortalPage.tsx'), 'utf8');
let policy;
test.before(() => {
  const policySource = page.match(/const developerPasswordPolicy = \[[\s\S]*?\] as const;/)?.[0];
  assert.ok(policySource, 'Developer password policy is present');
  policy = vm.runInNewContext(
    `${ts.transpileModule(policySource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}\ndeveloperPasswordPolicy;`
  );
});

test('Developer account, registration, and reset forms reject seven-character passwords', () => {
  const satisfies = value => policy.every(rule => rule.test(value));
  assert.equal(satisfies('Aa12!ab'), false);
  assert.equal(satisfies('Aa12!abc'), true);
  assert.equal(satisfies(`Aa12!${'x'.repeat(27)}`), true);
  assert.equal(satisfies(`Aa12!${'x'.repeat(28)}`), false);
  assert.equal((page.match(/minLength=\{8\}/g) || []).length, 5);
  assert.equal(page.includes('minLength={6}'), false);
  assert.equal(page.includes('6–32 characters'), false);
});

let readDeveloperResetLink;
test.before(() => {
  const resetStart = page.indexOf('export function readDeveloperResetLink(');
  const resetEnd = page.indexOf('function ResetPasswordScreen(', resetStart);
  assert.ok(resetStart >= 0 && resetEnd > resetStart);
  const resetContext = { exports: {}, URL, URLSearchParams };
  vm.runInNewContext(ts.transpileModule(page.slice(resetStart, resetEnd), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText, resetContext);
  ({ readDeveloperResetLink } = resetContext.exports);
});

test('Developer reset captures fragment and legacy query tokens without retaining them in the URL', () => {
  assert.deepEqual({ ...readDeveloperResetLink('https://developers.example.test/reset-password#token=abc%2F123') }, {
    token: 'abc/123', cleanPath: '/reset-password'
  });
  assert.deepEqual({ ...readDeveloperResetLink('https://developers.example.test/reset-password?token=legacy%2Ftoken&tab=security') }, {
    token: 'legacy/token', cleanPath: '/reset-password?tab=security'
  });
  assert.deepEqual({ ...readDeveloperResetLink('https://developers.example.test/reset-password?token=old#token=new') }, {
    token: 'new', cleanPath: '/reset-password'
  });
  assert.equal(readDeveloperResetLink('https://developers.example.test/login').token, '');
  assert.match(page, /useLayoutEffect\([\s\S]*?history\.replaceState\(window\.history\.state, "", current\.cleanPath\)/);
});

require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');
const { normalizeLogoBackgroundColor, logoColorParts, logoColorWithRgb, logoColorWithOpacity } = require('../src/vendor/logoBackgroundColor.ts');

test('color and opacity preserve explicit transparency and the legacy default', () => {
  assert.equal(normalizeLogoBackgroundColor(''), '');
  assert.equal(normalizeLogoBackgroundColor('#12345600'), '#12345600');
  assert.equal(normalizeLogoBackgroundColor('#abcdef80'), '#ABCDEF80');
  assert.equal(normalizeLogoBackgroundColor('#ABCDEFff'), '#ABCDEFFF');
  assert.equal(logoColorWithOpacity('#123456FF', 0), '#12345600');
  assert.equal(logoColorWithOpacity('#123456FF', 50), '#12345680');
  assert.equal(logoColorWithOpacity('#12345600', 100), '#123456FF');
  assert.equal(logoColorWithRgb('#ABCDEF80', '#123456'), '#12345680');
  assert.equal(logoColorParts('#12345680').opacity, 50);
  assert.equal(normalizeLogoBackgroundColor('rgba(1,2,3,1);color:red'), null);
  assert.equal(normalizeLogoBackgroundColor('#123456'), null);
});

test('invalid color prevents both profile and theme saves', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const start = source.indexOf('  async function handleSaveBusinessProfile(event:');
  const end = source.indexOf('  async function handleStartCheckout(', start);
  assert.ok(start >= 0 && end > start);
  const fragment = ts.transpile(source.slice(start, end));
  const calls = [];
  const context = {
    normalizeLogoBackgroundColor, canManageContactSettings: true, busyAction: '', profileThemeLoading: false,
    profileThemeError: '', businessProfileTheme: {logoBackgroundColor: '#oops'},
    setError: error => calls.push(['error', error]), runAction: async (...args) => { calls.push(['profile']); return true; },
    vendorDashboardOperations: {updateSettings() {}}, token: 'test', selectedTenantSlug: 'salon', settings: {},
    savedSettings: {current: {}}, handleSaveBusinessProfileTheme: async color => { calls.push(['theme', color]); return true; },
    unsavedForm: {current: {clear() {}}}, showSuccessNotification() {},
  };
  vm.runInNewContext(fragment + '\nthis.save = handleSaveBusinessProfile;', context);
  const event = {preventDefault() {}, currentTarget: {}};
  await context.save(event);
  assert.deepEqual(calls.map(item => item[0]), ['error']);
  calls.length = 0;
  context.businessProfileTheme.logoBackgroundColor = '#33669980';
  await context.save(event);
  assert.deepEqual(calls.map(item => item[0]), ['profile', 'theme']);
  assert.equal(calls[1][1], '#33669980');
});

test('preview uses the same custom frame variable as public cards', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const preview = source.slice(source.indexOf('  function renderBusinessProfilePreview()'), source.indexOf('  function markSettingsForm()'));
  assert.match(preview, /businessProfileTheme\.logoUrl && logoBackgroundColor/);
  assert.match(preview, /--vendor-theme-logo-custom-bg/);
  const css = fs.readFileSync(path.join(__dirname, '../src/styles.css'), 'utf8');
  assert.match(css, /background: var\(--vendor-theme-logo-custom-bg,/);
});

test('theme save retains the chosen alpha when it is reloaded', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const start = source.indexOf('  async function handleSaveBusinessProfileTheme(');
  const end = source.indexOf('  async function uploadLocationImage(', start);
  const fragment = ts.transpile(source.slice(start, end));
  let persisted;
  let reloaded;
  const context = {
    token: 'test', selectedTenantSlug: 'salon', businessProfileTheme: {logoBackgroundColor: '#111111FF', logoUrl: 'logo'},
    vendorDashboardOperations: {saveTheme: async (_token, _tenant, _location, payload) => {
      persisted = payload.theme;
      return {theme: {...persisted}};
    }},
    mergeTheme: theme => ({...theme}), savedProfileTheme: {current: null},
    setBusinessProfileTheme: theme => { reloaded = theme; }, setError() {}, setBusyAction() {},
  };
  vm.runInNewContext(fragment + '\nthis.save = handleSaveBusinessProfileTheme;', context);
  assert.equal(await context.save('#33669980'), true);
  assert.equal(persisted.logoBackgroundColor, '#33669980');
  assert.equal(reloaded.logoBackgroundColor, '#33669980');
  assert.equal(context.savedProfileTheme.current.logoBackgroundColor, '#33669980');
});

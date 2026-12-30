require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { locationPreferenceKey, requestedLocation, withLocationContext, readLocationPreference, saveLocationPreference, locationNavigationState, initialContextTab, selectedContextTab, isVendorCheckoutReturn } = require('../src/vendor/locationContext.ts');
const { initialQueueLocation } = require('../src/vendor/queueReviewRoute.ts');
const locations = [{slug:'main',isPrimary:true},{slug:'seaside'}];

test('location selection survives navigation and clears the previous request binding', () => {
  const search = withLocationContext('?workspace=operations&request=old&requestLocation=main&filter=waiting', 'salon', 'seaside');
  const params = new URLSearchParams(search);
  assert.equal(params.get('business'), 'salon');
  assert.equal(params.get('location'), 'seaside');
  assert.equal(params.get('filter'), 'waiting');
  assert.equal(params.has('request'), false);
  assert.equal(params.has('requestLocation'), false);
  assert.equal(initialQueueLocation(locations, search), 'seaside');
  assert.equal(initialQueueLocation(locations, '?location=main'), 'main'); // browser back or explicit link
});

test('bound request wins, inaccessible locations fall back to an authorized location', () => {
  assert.equal(requestedLocation('?business=salon&location=main&request=123&requestLocation=seaside', 'salon', 'main'), 'seaside');
  assert.equal(initialQueueLocation(locations, '?location=deleted', 'seaside'), 'seaside');
  assert.equal(initialQueueLocation(locations, '?location=deleted', 'also-deleted'), 'main');
  assert.equal(requestedLocation('?business=other&location=main', 'salon', 'seaside'), 'seaside');
});

test('preferences are scoped by user and business and storage failure is harmless', () => {
  const values = new Map();
  global.window = { localStorage: {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)} };
  saveLocationPreference('u1', 'salon', 'seaside');
  assert.equal(readLocationPreference('u1', 'salon'), 'seaside');
  assert.equal(readLocationPreference('u2', 'salon'), '');
  assert.equal(readLocationPreference('u1', 'other'), '');
  assert.notEqual(locationPreferenceKey('a:b','c'), locationPreferenceKey('a','b:c'));
  global.window.localStorage = {getItem(){throw Error('blocked')},setItem(){throw Error('blocked')}};
  assert.equal(readLocationPreference('u1', 'salon'), '');
  assert.doesNotThrow(() => saveLocationPreference('u1', 'salon', 'main'));
  delete global.window;
});

test('policy and resource navigation clear a stale queue request before remounting', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ts = require('typescript');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const { workspacePath } = require('../src/vendor/workspace.js');
  const stale = '?workspace=operations&request=old&requestLocation=main&business=salon&location=main&filter=waiting';
  const captured = [];
  const ctx = { location: { search: stale, state: {} }, selectedTenantSlug: 'salon', selectedLocationSlug: 'seaside', withLocationContext, locationNavigationState, workspacePath,
    requestLocationLeave: fn => fn(), requestServiceLeave: fn => fn(), setPolicyReviewTarget: () => {}, setServicesTab: () => {}, setLocationsTab: () => {}, setSelectedLocationSlug: () => {},
    crypto: { randomUUID: () => 'test-key' }, withoutPolicyReviewTarget: () => ({}), navigate: (url, options) => captured.push({ url, options }) };
  for (const [start, end, invoke] of [
    ['  function reviewLocationQueuePolicy(', '  function renderResourceConfigurationBody(', "reviewLocationQueuePolicy('service')"],
    ['  function openServiceResourceSettings(', '  function renderServiceDialog(', "openServiceResourceSettings('seaside','resources')"],
    ['  function openServiceResourceSettings(', '  function renderServiceDialog(', "openServiceResourceSettings('seaside','policy')"]
  ]) {
    const fragment = source.slice(source.indexOf(start), source.indexOf(end));
    assert.ok(fragment.startsWith(start), 'navigation handler found');
    vm.runInNewContext(ts.transpile(`${fragment}\n${invoke};`), ctx);
  }
  for (const {url} of captured) {
    const params = new URL(url, 'https://vendor.example').searchParams;
    assert.equal(params.get('location'), 'seaside');
    assert.equal(params.get('business'), 'salon');
    assert.equal(params.get('filter'), 'waiting');
    assert.equal(params.has('request'), false);
    assert.equal(params.has('requestLocation'), false);
    assert.equal(requestedLocation(params.toString(), 'salon', 'main'), 'seaside');
  }
  assert.equal(captured.length, 3);
  assert.equal(captured[0].options.state.policyReviewTarget.location, 'seaside');
  assert.equal(initialContextTab(captured[1].options.state, 'tenants', 'locations'), 'resources');
});

test('changing branches retains the selected availability tab after a dashboard remount', () => {
  const fs = require('node:fs'), path = require('node:path'), ts = require('typescript'), vm = require('node:vm');
  const { initialServicesTab, locationNavigationState } = require('../src/vendor/locationContext.ts');
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const fragment = source.slice(source.indexOf('  function selectConfigurationLocation('), source.indexOf('  function reviewLocationQueuePolicy('));
  assert.ok(fragment.startsWith('  function selectConfigurationLocation('));
  for (const tab of ['weekly', 'exceptions']) {
    const calls = [], reset = () => {};
    const context = { selectedLocationSlug: 'main', selectedTenantSlug: 'salon', currentSection: 'services', servicesTab: tab,
      location: { pathname: '/dashboard/services', search: '?business=salon&location=main&request=old&requestLocation=main', hash: '', state: { policyReviewTarget: {location:'main'}, other: 'kept' } },
      canLeaveFeature: () => true, withLocationContext, locationNavigationState,
      setSnapshot: reset, setServiceCounters: reset, setVendorBookings: reset, setBookingPagination: reset, setClients: reset, setHistory: reset,
      setBookingDetailOpen: reset, setBookingDetailBooking: reset, setBookingDetailModalId: reset, setSelectedCounterSlug: reset,
      setAvailabilityBlocks: reset, setAvailabilityExceptions: reset, setAvailabilitySummary: reset, setSelectedLocationSlug: reset,
      navigate: (destination, options) => calls.push({destination, options}) };
    vm.runInNewContext(ts.transpile(`${fragment}\nselectConfigurationLocation('seaside');`), context);
    assert.equal(calls.length, 1);
    assert.equal(new URLSearchParams(calls[0].destination.search).get('location'), 'seaside');
    assert.equal(new URLSearchParams(calls[0].destination.search).has('request'), false);
    assert.equal(initialServicesTab(calls[0].options.state), tab);
    assert.equal(calls[0].options.state.other, 'kept');
    assert.equal('policyReviewTarget' in calls[0].options.state, false);
    assert.equal(initialServicesTab({vendorServicesTab:'invalid'}), 'catalog');
    assert.equal(initialServicesTab(null), 'catalog');
  }
});

test('sidebar branch change preserves tab and respects the unsaved-changes guard', () => {
  const fs = require('node:fs'), path = require('node:path'), ts = require('typescript'), vm = require('node:vm');
  const { initialServicesTab, locationNavigationState } = require('../src/vendor/locationContext.ts');
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const fragment = source.slice(source.indexOf('function handleVendorLocationChange('), source.indexOf('function requestVendorEditorLeave('));
  assert.ok(fragment.startsWith('function handleVendorLocationChange('));
  const context = { withLocationContext, locationNavigationState, calls: [] };
  vm.runInNewContext(ts.transpile(fragment), context);
  const base = { value:'seaside', current:'main', canLeaveFeature:()=>true, reset:()=>{}, setSelectedLocationSlug:()=>{}, navigate:(destination, options)=>context.calls.push({destination, options}), pathname:'/dashboard/services', search:'?request=old&requestLocation=main', hash:'', tenant:'salon', routeState:{}, servicesTab:'exceptions', isServices:true };
  context.handleVendorLocationChange({...base, canLeaveFeature:()=>false});
  assert.equal(context.calls.length, 0);
  context.handleVendorLocationChange(base);
  assert.equal(context.calls.length, 1);
  assert.equal(initialServicesTab(context.calls[0].options.state), 'exceptions');
  assert.equal(new URLSearchParams(context.calls[0].destination.search).has('request'), false);
  context.handleVendorLocationChange({...base, isServices:false, contextTab:{section:'tenants',tab:'counters'}});
  assert.equal(initialContextTab(context.calls[1].options.state, 'tenants', 'locations'), 'counters');
});

test('saving weekly availability to another branch retains its tab and clears the old request', async () => {
  const fs = require('node:fs'), path = require('node:path'), ts = require('typescript'), vm = require('node:vm');
  const { initialServicesTab, locationNavigationState } = require('../src/vendor/locationContext.ts');
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const fragment = source.slice(source.indexOf('  async function handleSaveAvailabilityBlock('), source.indexOf('  async function handleSaveAvailabilityException('));
  assert.ok(fragment.startsWith('  async function handleSaveAvailabilityBlock('));
  const calls = [];
  const context = { withLocationContext, locationNavigationState, selectedTenantSlug: 'salon', selectedLocationSlug: 'main', currentSection: 'services', servicesTab: 'weekly',
    location: { pathname: '/dashboard/services', search: '?business=salon&location=main&request=old&requestLocation=main', hash: '', state: {} },
    availabilityBlockForm: {locationSlug:'seaside'}, editingAvailabilityBlockId:null, token:'test',
    vendorDashboardCatalog: {saveAvailabilityBlock:async()=>{}}, reloadAvailability:async()=>{}, reloadBookings:async()=>{},
    setBusyAction:()=>{}, setError:()=>{}, setSelectedLocationSlug:()=>{}, unsavedForm:{current:{clear:()=>{}}}, setAvailabilityBlockDialogOpen:()=>{}, showSuccessNotification:()=>{},
    getErrorMessage: error => String(error), navigate:(destination,options)=>calls.push({destination,options}) };
  vm.runInNewContext(ts.transpile(fragment), context);
  await context.handleSaveAvailabilityBlock({ preventDefault(){}, currentTarget:{} });
  assert.equal(calls.length, 1);
  assert.equal(initialServicesTab(calls[0].options.state), 'weekly');
  assert.equal(new URLSearchParams(calls[0].destination.search).get('location'), 'seaside');
  assert.equal(new URLSearchParams(calls[0].destination.search).has('request'), false);
});

test('sidebar branch changes restore only the current valid location, settings or account tab', () => {
  for (const [section, tab, fallback] of [['tenants','resources','locations'], ['tenants','counters','locations'], ['settings','notifications','contact'], ['account','profile','billing']]) {
    const state = locationNavigationState({policyReviewTarget:{location:'old'}, other:'kept'}, 'catalog', false, {section, tab});
    assert.equal(initialContextTab(state, section, fallback), tab);
    assert.equal(state.other, 'kept');
    assert.equal('policyReviewTarget' in state, false);
    assert.equal(initialContextTab(state, 'different', 'fallback'), 'fallback');
  }
  assert.equal(initialContextTab({vendorContextTab:{section:'tenants',tab:'untrusted'}}, 'tenants', 'locations'), 'locations');
});


test('active context tab is selected by the current section', () => {
  assert.equal(selectedContextTab('tenants', 'resources', 'notifications', 'profile'), 'resources');
  assert.equal(selectedContextTab('settings', 'resources', 'notifications', 'profile'), 'notifications');
  assert.equal(selectedContextTab('account', 'resources', 'notifications', 'profile'), 'profile');
});

test('Account restores old Subscription entries in Billing and preserves Security', () => {
  const accountState = tab => ({ vendorContextTab: { section: 'account', tab } });
  assert.equal(initialContextTab(accountState('subscription'), 'account', 'profile'), 'billing');
  assert.equal(initialContextTab(accountState('security'), 'account', 'billing'), 'security');
  assert.equal(initialContextTab(accountState('subscription'), 'settings', 'contact'), 'contact');
  assert.deepEqual(locationNavigationState({}, 'catalog', false, accountState('billing').vendorContextTab), accountState('billing'));
});

test('only Vendor checkout completion and cancellation parameters identify return navigation', () => {
  assert.equal(isVendorCheckoutReturn('?billing=success&checkout=321&business=salon'), true);
  assert.equal(isVendorCheckoutReturn('?billing=cancelled&business=salon'), true);
  assert.equal(isVendorCheckoutReturn('?billing=success&checkout='), false);
  assert.equal(isVendorCheckoutReturn('?billing=unknown&checkout=321'), false);
  assert.equal(isVendorCheckoutReturn('?business=salon'), false);
});

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerVendorDetailsPage.tsx'), 'utf8');
const ast = ts.createSourceFile('vendor.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let showSkeleton;
let restoreJoinFocus;
let locationWeekday;
let formatHours;
before(() => {
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'shouldShowVendorDetailsSkeleton');
  assert.ok(declaration, 'initial vendor context gate must exist');
  const js = ts.transpileModule(declaration.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const box = { exports: {} };
  vm.runInNewContext(js, box);
  showSkeleton = box.exports.shouldShowVendorDetailsSkeleton;
  const focusDeclaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'restoreVendorJoinFocus');
  assert.ok(focusDeclaration, 'join return focus must defer until the vendor page mounts');
  const focusJs = ts.transpileModule(`${focusDeclaration.getText(ast)}\nexports.restoreVendorJoinFocus = restoreVendorJoinFocus;`, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(focusJs, box);
  restoreJoinFocus = box.exports.restoreVendorJoinFocus;
  const daysDeclaration = ast.statements.find(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(item => item.name.getText(ast) === 'days'));
  const hourNames = ['currentLocationWeekday', 'parseHourMinutes', 'formatCustomerHourWindow', 'formatCustomerHoursForDay'];
  const hourDeclarations = hourNames.map(name => ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name));
  assert.ok(daysDeclaration && hourDeclarations.every(Boolean), 'location-aware hours formatting must be present');
  const hoursJs = ts.transpileModule(`${[daysDeclaration, ...hourDeclarations].map(node => node.getText(ast)).join('\n')}\nexports.currentLocationWeekday = currentLocationWeekday; exports.formatCustomerHoursForDay = formatCustomerHoursForDay;`, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(hoursJs, box);
  locationWeekday = box.exports.currentLocationWeekday;
  formatHours = box.exports.formatCustomerHoursForDay;
});
const ready = {
  hasSlug: true,
  profilePending: false,
  profileFetched: true,
  hasVendor: true,
  hasLocation: true,
  queueEnabled: true,
  bookingEnabled: true,
  queuePending: false,
  queueFetched: true,
  servicesPending: false,
  servicesFetched: true,
  ratingsPending: false,
  ratingsFetched: true,
  signedIn: false,
  favoritesPending: false,
  favoritesFetched: true,
};

test('initial vendor details wait for the profile and enabled public context', () => {
  assert.equal(showSkeleton({ ...ready, profilePending: true, profileFetched: false, hasVendor: false }), true);
  assert.equal(showSkeleton({ ...ready, queuePending: true, queueFetched: false }), true);
  assert.equal(showSkeleton({ ...ready, servicesPending: true, servicesFetched: false }), true);
  assert.equal(showSkeleton({ ...ready, ratingsPending: true, ratingsFetched: false }), true);
  assert.equal(showSkeleton(ready), false);
});

test('failed, disabled, and missing-branch queries never hold the page indefinitely', () => {
  assert.equal(showSkeleton({ ...ready, hasVendor: false }), false);
  assert.equal(showSkeleton({ ...ready, hasSlug: false, hasVendor: false, profilePending: true, profileFetched: false }), false);
  assert.equal(showSkeleton({ ...ready, bookingEnabled: false, servicesPending: true, servicesFetched: false }), false);
  assert.equal(showSkeleton({ ...ready, queueEnabled: false, queuePending: true, queueFetched: false }), false);
  assert.equal(showSkeleton({ ...ready, hasLocation: false, queuePending: true, queueFetched: false, servicesPending: true, servicesFetched: false }), false);
});

test('signed-in favorites wait once, while settled context avoids refresh flashes', () => {
  assert.equal(showSkeleton({ ...ready, signedIn: true, favoritesPending: true, favoritesFetched: false }), true);
  assert.equal(showSkeleton({ ...ready, favoritesPending: true, favoritesFetched: false }), false);
  assert.equal(showSkeleton({ ...ready, signedIn: true }), false);
});

test('settled errors keep their page during retry while a new query key gets its own initial shell', () => {
  const queueError = { ...ready, queuePending: false, queueFetched: true };
  assert.equal(showSkeleton(queueError), false);
  assert.equal(showSkeleton({ ...queueError, queuePending: true }), false, 'retry after queue error retains the inline error');
  assert.equal(showSkeleton({ ...ready, profilePending: true }), false, 'profile retry retains its error/retry screen');
  assert.equal(showSkeleton({ ...ready, servicesPending: true, ratingsPending: true, signedIn: true, favoritesPending: true }), false);
  assert.equal(showSkeleton({ ...ready, queuePending: true, queueFetched: false }), true, 'a newly selected branch starts a fresh queue query');
  assert.equal(showSkeleton({ ...ready, profilePending: true, profileFetched: false, hasVendor: false }), true, 'a new vendor slug starts a fresh profile query');
});

test('join return focus waits for the real page and respects a newer user focus move', () => {
  let focused = '';
  const body = {};
  const trigger = { focus: () => { focused = 'join'; } };
  const section = { querySelector: () => trigger, focus: () => { focused = 'section'; } };
  assert.equal(restoreJoinFocus(null, body, body), false);
  assert.equal(focused, '', 'the skeleton cannot consume the restoration');
  assert.equal(restoreJoinFocus(section, body, body), true);
  assert.equal(focused, 'join');
  focused = '';
  assert.equal(restoreJoinFocus(section, { focus() {} }, body), true);
  assert.equal(focused, '', 'a user-focused control is not overridden');
  const noTriggerSection = { querySelector: () => null, focus: () => { focused = 'section'; } };
  assert.equal(restoreJoinFocus(noTriggerSection, body, body), true);
  assert.equal(focused, 'section', 'non-joinable vendor pages retain the section fallback');
});

test('operating hours highlight the current weekday in the selected location timezone', () => {
  const nearMidnight = new Date('2026-12-03T23:30:00Z');
  assert.equal(locationWeekday('Asia/Manila', nearMidnight), 5, 'Friday in Manila');
  assert.equal(locationWeekday('America/Los_Angeles', nearMidnight), 4, 'Thursday in Los Angeles');
  assert.equal(locationWeekday('Invalid/Zone', nearMidnight), null, 'invalid timezone cannot highlight a browser-local day');
  assert.equal(locationWeekday(undefined, nearMidnight), null, 'missing legacy timezone has no current-day highlight');
});

test('operating hours use 12-hour time for each window, including midnight, noon, overnight, and Closed', () => {
  const hours = [
    { weekday: 1, opensAt: '00:00', closesAt: '12:00', isClosed: false },
    { weekday: 1, opensAt: '13:30', closesAt: '15:30', isClosed: false },
    { weekday: 2, opensAt: '18:00', closesAt: '02:00', isClosed: false },
    { weekday: 3, opensAt: '00:00', closesAt: '00:00', isClosed: false },
    { weekday: 4, opensAt: '09:00', closesAt: '17:00', isClosed: true },
  ];
  assert.deepEqual(Array.from(formatHours(hours, 1)), ['12:00 AM - 12:00 PM', '1:30 PM - 3:30 PM']);
  assert.deepEqual(Array.from(formatHours(hours, 2)), ['6:00 PM - 2:00 AM next day']);
  assert.deepEqual(Array.from(formatHours(hours, 3)), ['Open 24 hours']);
  assert.deepEqual(Array.from(formatHours(hours, 4)), ['Closed']);
  assert.deepEqual(Array.from(formatHours(hours, 5)), ['Closed']);
});

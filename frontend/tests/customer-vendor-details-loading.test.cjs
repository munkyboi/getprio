const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerVendorDetailsPage.tsx'), 'utf8');
const ast = ts.createSourceFile('vendor.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'shouldShowVendorDetailsSkeleton');
assert.ok(declaration, 'initial vendor context gate must exist');
const js = ts.transpileModule(declaration.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const box = { exports: {} };
vm.runInNewContext(js, box);
const showSkeleton = box.exports.shouldShowVendorDetailsSkeleton;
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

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
  hasVendor: true,
  hasLocation: true,
  queueEnabled: true,
  bookingEnabled: true,
  queuePending: false,
  servicesPending: false,
  ratingsPending: false,
  signedIn: false,
  favoritesPending: false,
};

test('initial vendor details wait for the profile and enabled public context', () => {
  assert.equal(showSkeleton({ ...ready, profilePending: true, hasVendor: false }), true);
  assert.equal(showSkeleton({ ...ready, queuePending: true }), true);
  assert.equal(showSkeleton({ ...ready, servicesPending: true }), true);
  assert.equal(showSkeleton({ ...ready, ratingsPending: true }), true);
  assert.equal(showSkeleton(ready), false);
});

test('failed, disabled, and missing-branch queries never hold the page indefinitely', () => {
  assert.equal(showSkeleton({ ...ready, hasVendor: false }), false);
  assert.equal(showSkeleton({ ...ready, hasSlug: false, hasVendor: false, profilePending: true }), false);
  assert.equal(showSkeleton({ ...ready, bookingEnabled: false, servicesPending: true }), false);
  assert.equal(showSkeleton({ ...ready, queueEnabled: false, queuePending: true }), false);
  assert.equal(showSkeleton({ ...ready, hasLocation: false, queuePending: true, servicesPending: true }), false);
});

test('signed-in favorites wait once, while settled context avoids refresh flashes', () => {
  assert.equal(showSkeleton({ ...ready, signedIn: true, favoritesPending: true }), true);
  assert.equal(showSkeleton({ ...ready, favoritesPending: true }), false);
  assert.equal(showSkeleton({ ...ready, signedIn: true }), false);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/pages/CustomerBookingDetailPage.tsx'), 'utf8');
const ast = ts.createSourceFile('CustomerBookingDetailPage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function extract(name) {
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(declaration, `${name} must exist`);
  const js = ts.transpileModule(declaration.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const box = { exports: {} };
  vm.runInNewContext(js, box);
  return box.exports[name];
}

const parse = extract('parseOwnedBookingStreamDetail');
const delay = extract('bookingStreamRetryDelay');
function extractLocalArrow(name, globals) {
  let declaration;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) declaration = node;
    if (!declaration) ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.ok(declaration?.initializer, `${name} must exist`);
  const js = ts.transpileModule(`module.exports = ${declaration.initializer.getText(ast)}`, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const box = { module: { exports: null }, ...globals };
  vm.runInNewContext(js, box);
  return box.module.exports;
}
const expected = { id: 'b1', tenantId: 't1', locationId: 'l1', tenantSlug: 'vendor', locationSlug: 'main', reference: 'BOOK-1' };
const detail = { ...expected, customerEmail: 'customer@example.test', status: 'confirmed', updatedAt: '2026-12-03T12:00:00Z' };

test('owner booking event accepts only the current booking, tenant, location and reference', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(parse(JSON.stringify({ booking: detail }), expected))), detail);
  for (const key of Object.keys(expected)) {
    assert.equal(parse(JSON.stringify({ booking: { ...detail, [key]: 'other' } }), expected), null, key);
  }
  assert.equal(parse(JSON.stringify({ booking: { ...detail, customerEmail: null } }), expected), null);
  assert.equal(parse('{broken', expected), null);
  assert.equal(parse('{}', expected), null);
});

test('booking stream reconnect uses bounded exponential delay and Retry-After', () => {
  assert.equal(delay(0, 0, 1000), 2000);
  assert.equal(delay(1, 0, 1000), 4000);
  assert.equal(delay(9, 0, 1000), 60000);
  assert.equal(delay(0, 12000, 1000), 11000);
});

test('an invalidated fallback GET still schedules stream recovery after an action', async () => {
  const delays = [];
  const readBooking = extractLocalArrow('readBooking', {
    active: true, terminal: false, document: { hidden: false }, controller: null,
    loadBooking: async () => null, gate: { sameScope: () => true }, scope: 1,
    source: null, scheduleRead: value => delays.push(value),
    bookingStreamRetryDelay: delay, attempts: 0, retryAt: 0,
    AbortController
  });
  await readBooking();
  assert.deepEqual(delays, [2000]);
});

test('healthy owner and scoped queue streams do not poll or refetch on every event', () => {
  assert.match(source, /addEventListener\("booking",/);
  assert.match(source, /\/account\/bookings\/\$\{encodeURIComponent\(expected\.id\)\}\/stream/);
  assert.match(source, /\/stream\$\{query\}/);
  assert.match(source, /withCredentials: true/g);
  assert.match(source, /selectLinkedBookingFocusTicket\(JSON\.parse\(event\.data\)/);
  assert.doesNotMatch(source, /setInterval\(\(\) => \{\s*void loadBooking/);
  assert.doesNotMatch(source, /eventSource\.onmessage = \(\) => \{\s*void loadBooking/);
  assert.doesNotMatch(source, /\/stream`;/);
});

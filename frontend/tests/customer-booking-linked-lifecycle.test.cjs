const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/pages/CustomerBookingDetailPage.tsx'), 'utf8');
const ast = ts.createSourceFile('booking.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'selectLinkedBookingFocusTicket');
assert.ok(declaration, 'linked ticket identity selector must exist');
const js = ts.transpileModule(declaration.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const box = { exports: {} };
vm.runInNewContext(js, box);
const select = box.exports.selectLinkedBookingFocusTicket;

const booking = { tenantSlug: 'business-a', locationSlug: 'location-a', linkedTicket: { id: 'ticket-a', lookupCode: 'lookup-a' } };
const ticket = { id: 'ticket-a', lookupCode: 'lookup-a', status: 'called', customerConfirmedAt: '2026-11-29T08:00:00Z' };
const snapshot = { tenant: { slug: 'business-a' }, location: { slug: 'location-a' }, focusTicket: ticket };

test('booking lifecycle only reads the exact linked ticket and location', () => {
  assert.equal(select(snapshot, booking), ticket);
  assert.equal(select({ ...snapshot, focusTicket: { ...ticket, id: 'ticket-b' } }, booking), null);
  assert.equal(select({ ...snapshot, focusTicket: { ...ticket, lookupCode: 'lookup-b' } }, booking), null);
  assert.equal(select({ ...snapshot, focusTicket: null }, booking), null);
  assert.equal(select({ ...snapshot, tenant: { slug: 'business-b' } }, booking), null);
  assert.equal(select({ ...snapshot, location: { slug: 'location-b' } }, booking), null);
  assert.equal(select(snapshot, { ...booking, linkedTicket: null }), null);
});

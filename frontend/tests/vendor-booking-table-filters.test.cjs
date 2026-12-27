const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../src/vendor/booking/bookingTableFilters.ts'), 'utf8');
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const loaded = { exports: {} }; new Function('module', 'exports', output)(loaded, loaded.exports);
const { defaultBookingTableFilters, parseBookingQuery, readBookingTableFilters, writeBookingTableFilters } = loaded.exports;
test('structured booking search keeps free text and unknown tokens while applying multiple filters', () => {
  const result = parseBookingQuery('Carlo status:pending,confirmed payment:paid checked-in:no receipt:yes status:wrong', defaultBookingTableFilters);
  assert.equal(result.search, 'Carlo status:wrong');
  assert.deepEqual(result.filters.statuses, ['pending','confirmed']);
  assert.deepEqual(result.filters.paymentStatuses, ['paid']);
  assert.equal(result.filters.checkedIn, false); assert.equal(result.filters.hasReceipt, true);
});
test('booking filter route round trips validated state without changing unrelated parameters', () => {
  const value = { ...defaultBookingTableFilters, statuses: ['confirmed','expired'], checkedIn: false, hasReceipt: true, sort: 'customer', direction: 'desc' };
  const result = writeBookingTableFilters('?location=main', value);
  assert.equal(new URLSearchParams(result).get('location'), 'main');
  assert.equal(new URLSearchParams(result).get('bookingTableState'), '1');
  assert.equal(new URLSearchParams(writeBookingTableFilters('?bookingStatus=pending', defaultBookingTableFilters)).get('bookingTableState'), '1');
  assert.deepEqual(readBookingTableFilters(result), { ...value, paymentStatuses: [] });
  assert.deepEqual(readBookingTableFilters('?bookingStatuses=bogus,pending&bookingCheckedIn=other').statuses, ['pending']);
});

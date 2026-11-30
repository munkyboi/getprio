require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {ApiError} = require('../src/api/client.ts');
const {isExpiredArrivalPassError, normalizeArrivalCode} = require('../src/components/TicketScannerModal.tsx');

test('only the expired or unavailable barcode rejection requests a fresh pass', () => {
  const expired = new ApiError('This QR code expired or is no longer available. Ask the customer to refresh it.', 409, {code: 'TICKET_BARCODE_INVALID'});
  const wrongPass = new ApiError('Scanned ticket does not match the current called ticket.', 409, {code: 'TICKET_BARCODE_INVALID'});
  const changedCounter = new ApiError('This counter changed.', 409, {code: 'CURRENT_TICKET_CHANGED'});
  const transport = new Error('Network unavailable');
  assert.equal(isExpiredArrivalPassError(expired), true);
  for (const error of [wrongPass, changedCounter, transport, new ApiError(expired.message, 400, {code: 'TICKET_BARCODE_INVALID'})]) {
    assert.equal(isExpiredArrivalPassError(error), false);
  }
  assert.equal(normalizeArrivalCode(` qb${'a'.repeat(32)} `), `QB${'A'.repeat(32)}`);
  assert.equal(normalizeArrivalCode('abc12345'), 'ABC12345');
});

test('scanner clears only when parent signals an expired pass and retains other errors', () => {
  const scanner = fs.readFileSync(path.resolve(__dirname, '../src/components/TicketScannerModal.tsx'), 'utf8');
  const dashboard = fs.readFileSync(path.resolve(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  assert.match(scanner, /if \(expiredPassRetryKey > 0\) setLookupCode\(""\);/);
  assert.match(scanner, /\}, \[expiredPassRetryKey\]\);/);
  assert.match(dashboard, /if \(isExpiredArrivalPassError\(confirmError\)\) \{[\s\S]*?setExpiredPassRetryKey\(current => current \+ 1\);[\s\S]*?\} else \{\s*setTicketScannerError\(getErrorMessage\(confirmError\)\);/);
  assert.match(dashboard, /expiredPassRetryKey=\{expiredPassRetryKey\}/);
});

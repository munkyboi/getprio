const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../src/vendor/booking/manualGuestBookingValidation.ts'), 'utf8');
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const loaded = { exports: {} }; new Function('module', 'exports', output)(loaded, loaded.exports);
const { completeSelection, isAmbiguousSubmissionStatus } = loaded.exports;
const duration = { minCount: 1, maxCount: 5, stepCount: 2 };
const service = { id: 's', resourceReady: true, assignment: 'named', quantityMax: 1, duration, resources: [{ id: 'one', enabled: true }], extras: [{ serviceId: 'e', required: false }] };
const extra = { id: 'e', resourceReady: true, assignment: 'named', quantityMax: 2, duration, resources: [{ id: 'two', enabled: true }] };
const catalog = { services: [service, extra] };
const root = () => [{ serviceId: 's', resources: [{ resourceMemberId: 'one', quantity: 1, durationCount: 1, extras: [] }] }];
test('guest resource selection rejects incomplete optional named extras and invalid duration counts', () => {
  assert.equal(completeSelection(catalog, root(), false), true);
  const missing = root(); missing[0].resources[0].extras.push({ serviceId: 'e', quantity: 1, durationCount: 1, resourceMemberIds: [] });
  assert.equal(completeSelection(catalog, missing, false), false);
  missing[0].resources[0].extras[0].resourceMemberIds = ['two'];
  assert.equal(completeSelection(catalog, missing, false), true);
  missing[0].resources[0].durationCount = 2;
  assert.equal(completeSelection(catalog, missing, false), false);
  assert.equal(completeSelection(catalog, root(), true), false);
});
test('timeouts and uncertain errors keep the exact original request for retry', () => {
  for (const status of [null, 408, 500, 503]) assert.equal(isAmbiguousSubmissionStatus(status), true);
  assert.equal(isAmbiguousSubmissionStatus(409, 'IDEMPOTENCY_CONFLICT'), true);
  assert.equal(isAmbiguousSubmissionStatus(400), false);
  assert.equal(isAmbiguousSubmissionStatus(409, 'BOOKING_PRICE_CHANGED'), false);
});

test('guest booking date and slot validation reject past or invalid values', () => {
  const { isCurrentOrFutureDate, isFutureSlot } = loaded.exports;
  assert.equal(isCurrentOrFutureDate('2026-12-20', '2026-12-21'), false);
  assert.equal(isCurrentOrFutureDate('2026-12-21', '2026-12-21'), true);
  assert.equal(isCurrentOrFutureDate('2026-12-22', '2026-12-21'), true);
  assert.equal(isCurrentOrFutureDate('2026-02-30', '2026-02-01'), false);
  assert.equal(isCurrentOrFutureDate('', '2026-12-21'), false);
  const now = Date.parse('2026-12-21T00:00:00Z');
  assert.equal(isFutureSlot('2026-12-20T23:59:00Z', now), false);
  assert.equal(isFutureSlot('2026-12-21T00:00:00Z', now), false);
  assert.equal(isFutureSlot('2026-12-21T00:01:00Z', now), true);
  assert.equal(isFutureSlot('invalid', now), false);
});

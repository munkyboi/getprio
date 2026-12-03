require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiError } = require('../src/api/client.ts');
const { queueReadCoolingDown, queueReadCooldownDelay, queueReadRetry, withQueueReadCooldown } = require('../src/vendor/queueReadRequest.ts');

test('Vendor queue reads honor Retry-After without another network attempt', async () => {
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  let calls = 0;
  const limited = new ApiError('Too many requests', 429, {retryAt: 6_000});
  try {
    await assert.rejects(withQueueReadCooldown(async () => { calls++; throw limited; }), limited);
    assert.equal(queueReadCoolingDown(), true);
    assert.equal(queueReadCooldownDelay(), 5_000);
    assert.equal(queueReadRetry(0, limited), false);
    await assert.rejects(withQueueReadCooldown(async () => { calls++; return 'unexpected'; }), limited);
    assert.equal(calls, 1);
    now = 6_000;
    assert.equal(queueReadCoolingDown(), false);
    assert.equal(await withQueueReadCooldown(async () => { calls++; return 'recovered'; }), 'recovered');
    assert.equal(calls, 2);
  } finally {
    Date.now = originalNow;
  }
});

test('a 429 without Retry-After uses a bounded 30-second fallback', async () => {
  const originalNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  let calls = 0;
  try {
    await assert.rejects(withQueueReadCooldown(async () => { calls++; throw new ApiError('limited', 429); }), /limited/);
    now += 29_999;
    await assert.rejects(withQueueReadCooldown(async () => { calls++; return 'early'; }), /limited/);
    assert.equal(calls, 1);
    now += 1;
    assert.equal(await withQueueReadCooldown(async () => { calls++; return 'ready'; }), 'ready');
    assert.equal(calls, 2);
  } finally {
    Date.now = originalNow;
  }
});

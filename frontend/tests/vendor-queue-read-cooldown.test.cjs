require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ApiError } = require('../src/api/client.ts');
const { queueReadCoolingDown, queueReadCooldownDelay, queueReadRetry, queueAutoPageDelay, scheduleQueueAutoPage, withQueueReadCooldown } = require('../src/vendor/queueReadRequest.ts');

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

test('active and skipped pagination pause during cooldown and resume once after its deadline', async () => {
  const originalNow=Date.now,originalSchedule=global.setTimeout,originalCancel=global.clearTimeout;
  let now=100_000,id=0,attempts=0;const timers=new Map();
  Date.now=()=>now;
  global.setTimeout=(callback,delay)=>{const key=++id;timers.set(key,{callback,delay});return key;};
  global.clearTimeout=key=>timers.delete(key);
  try{
    const limited=new ApiError('limited',429,{retryAt:105_000});
    await assert.rejects(withQueueReadCooldown(async()=>{throw limited;}),limited);
    const page={hasNextPage:true,isPending:false,isFetchingNextPage:false,isFetchNextPageError:true,error:limited};
    const stopActive=scheduleQueueAutoPage(page,()=>attempts++);
    const stopSkipped=scheduleQueueAutoPage(page,()=>attempts++);
    assert.equal(attempts,0);
    assert.deepEqual([...timers.values()].map(value=>value.delay),[5_025,5_025]);
    now=105_000;
    for(const [key,value] of [...timers]){timers.delete(key);value.callback();}
    assert.equal(attempts,2);
    assert.equal(timers.size,0);
    stopActive();stopSkipped();
    assert.equal(queueAutoPageDelay({...page,isFetchNextPageError:true,error:new ApiError('failed',500)}),null);
  }finally{Date.now=originalNow;global.setTimeout=originalSchedule;global.clearTimeout=originalCancel;}
});

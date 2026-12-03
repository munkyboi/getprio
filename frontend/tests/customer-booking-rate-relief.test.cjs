require('tsx/cjs');
require.extensions['.css']=()=>{};
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {nextBookingRefreshDelay,nextBookingVisibilityDelay,availableBookingSlots,sameBookingCatalog,shouldUseResourceBooking}=require('../src/pages/BookingRequestPage.tsx');

test('transient failures back off and a shared Retry-After deadline dominates both refresh loops',()=>{
  const now=1_000_000;
  assert.equal(nextBookingRefreshDelay(1,0,now),2_000);
  assert.equal(nextBookingRefreshDelay(2,0,now),4_000);
  assert.equal(nextBookingRefreshDelay(6,0,now),60_000);
  assert.equal(nextBookingRefreshDelay(2,now+90_000,now),90_000);
  assert.equal(nextBookingRefreshDelay(2,now-1,now),4_000);
});

test('short visibility changes keep the original due time; overdue reads resume once',()=>{
  const now=1_000_000;
  assert.equal(nextBookingVisibilityDelay(now+300_000,0,now+1_000),299_000);
  assert.equal(nextBookingVisibilityDelay(now+60_000,0,now+1_000),59_000);
  assert.equal(nextBookingVisibilityDelay(now+60_000,0,now+61_000),0);
  assert.equal(nextBookingVisibilityDelay(now,now+90_000,now+1_000),89_000);
  assert.equal(nextBookingVisibilityDelay(now+60_000,now+90_000,now+1_000),89_000);
});

test('expired starts leave the display and cannot remain selected as the clock advances',()=>{
  const now=Date.parse('2026-12-04T10:00:00Z');
  const slots=[
    {startAt:new Date(now-1).toISOString(),endAt:new Date(now+1000).toISOString()},
    {startAt:new Date(now).toISOString(),endAt:new Date(now+1000).toISOString()},
    {startAt:new Date(now+30*60_000).toISOString(),endAt:new Date(now+60*60_000).toISOString()},
  ];
  assert.deepEqual(availableBookingSlots(slots,now),[slots[2]]);
  assert.deepEqual(availableBookingSlots(slots,now+30*60_000),[]);
});

test('catalog identity changes only for a changed version or changed content',()=>{
  const current={catalogVersion:'v1',enabled:true,services:[{id:'one',name:'Service'}]};
  assert.equal(sameBookingCatalog(current,{...current,services:[{...current.services[0]}]}),true);
  assert.equal(sameBookingCatalog(current,{...current,catalogVersion:'v2'}),false);
  assert.equal(sameBookingCatalog(current,{...current,services:[{id:'one',name:'Updated'}]}),false);
  assert.equal(sameBookingCatalog(null,current),false);
});

test('resource booking mode resolves with the catalog before slots request and preserves an explicit ordinary choice',()=>{
  const catalog={enabled:true,resourceServiceIds:['resource-1'],resourceServiceSlugs:['massage']};
  assert.equal(shouldUseResourceBooking(null,'massage','vendor:main',null,false),false);
  assert.equal(shouldUseResourceBooking(catalog,'massage','vendor:main',null,false),true);
  assert.equal(shouldUseResourceBooking(catalog,'massage','vendor:main',{scopeKey:'vendor:main',resources:false},false),false);
  assert.equal(shouldUseResourceBooking(catalog,'massage','vendor:other',{scopeKey:'vendor:main',resources:false},false),true);
  assert.equal(shouldUseResourceBooking(catalog,'ordinary','vendor:main',{scopeKey:'vendor:main',resources:true},false),true);
  assert.equal(shouldUseResourceBooking(catalog,'ordinary','vendor:main',{scopeKey:'vendor:main',resources:false},true),true);
  assert.equal(shouldUseResourceBooking({...catalog,enabled:false},'massage','vendor:main',null,false),false);
});

test('form refreshes reconcile at bounded intervals without reacting to queue messages',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../src/pages/BookingRequestPage.tsx'),'utf8');
  const catalogEffect=source.slice(source.indexOf('const scope=`${token}:${vendor.slug}:${selectedLocationSlug}`'),source.indexOf('const changeResourceSelections='));
  assert.match(catalogEffect,/schedule\(CATALOG_RECONCILE_MS\)/);
  assert.doesNotMatch(catalogEffect,/EventSource|\.onmessage|setInterval/);
  assert.match(source,/schedule\(SLOT_RECONCILE_MS\)/);
  assert.doesNotMatch(source,/resourceRefresh/);
  assert.doesNotMatch(source,/setResourceBooking\(/);
  assert.match(source,/document\.visibilityState/g);
  assert.match(source,/formRetryAtRef\.current>Date\.now\(\)/g);
  assert.match(source,/toTimestamp\(selectedSlot\.startAt\)<=Date\.now\(\)/);
});

test('switching branch fences prior responses without clearing an active 429 deadline',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../src/pages/BookingRequestPage.tsx'),'utf8');
  const catalogEffect=source.slice(source.indexOf('const scope=`${token}:${vendor.slug}:${selectedLocationSlug}`'),source.indexOf('const changeResourceSelections='));
  assert.match(catalogEffect,/if\(scopeChanged\)\{[\s\S]*setResourceCatalog\(null\)/);
  assert.match(catalogEffect,/if\(!active\|\|requestController\.signal\.aborted\)return/);
  assert.match(catalogEffect,/controller\?\.abort\(\)/);
  assert.doesNotMatch(catalogEffect,/formRetryAtRef\.current\s*=\s*0/);
  assert.match(source,/nextBookingVisibilityDelay\(dueAt,retryAt\(\)\)/);
  assert.match(source,/createVisibleBookingRefreshTimer\(refresh,\(\)=>formRetryAtRef\.current,\(\)=>active\)/g);
  assert.doesNotMatch(source,/else schedule\(0\)/);
});

test('stale catalog slot errors reconcile the catalog and stop stale slot retries',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../src/pages/BookingRequestPage.tsx'),'utf8');
  const catchStart=source.indexOf('if(slotError instanceof ApiError&&slotError.code==="BOOKING_CATALOG_CHANGED")');
  assert.notEqual(catchStart,-1);
  const staleBranch=source.slice(catchStart,source.indexOf('setSlotsNeedCatalogRefresh(false);',catchStart));
  assert.match(staleBranch,/setCatalogRetry\(value=>value\+1\)/);
  assert.match(staleBranch,/waitingForCatalogChange=true/);
  assert.match(staleBranch,/setOtp\(null\);setOtpCode\(""\);setBookingVerificationToken\(""\)/);
  assert.match(staleBranch,/return;/);
  assert.doesNotMatch(staleBranch,/refreshTimer\.schedule/);
  assert.match(source,/if\(!active\|\|waitingForCatalogChange\|\|document\.visibilityState!=="visible"\|\|controller\)return/);
  assert.match(source,/if\(slotsNeedCatalogRefresh\)setCatalogRetry\(value=>value\+1\)/);
  assert.match(source,/disabled=\{\s*submitting \|\|\s*Boolean\(slotsError\)/);
  assert.match(source,/if\(scopeChanged\)\{[\s\S]*?setSelectedSlotStartAt\(""\);setSlotsLoading\(true\);\s*setOtp\(null\);setOtpCode\(""\);setBookingVerificationToken\(""\)/);
});

test('pending verification responses cannot restore an invalidated booking time',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../src/pages/BookingRequestPage.tsx'),'utf8');
  const submit=source.slice(source.indexOf('async function handleSubmit('),source.indexOf('async function handleSubmitPaymentProof('));
  assert.match(source,/bookingAvailabilityEpochRef\.current\+\+;[\s\S]*setSelectedSlotStartAt\(""\)/);
  assert.match(submit,/const availabilityEpoch=bookingAvailabilityEpochRef\.current/);
  assert.match(submit,/if\(availabilityEpoch!==bookingAvailabilityEpochRef\.current\)return;\s*setOtp\(otpResponse\)/);
  assert.match(submit,/if\(availabilityEpoch!==bookingAvailabilityEpochRef\.current\)return;\s*setBookingVerificationToken\(verified\.bookingVerificationToken\)/);
  assert.match(submit,/if\(availabilityEpoch!==bookingAvailabilityEpochRef\.current\)return;\s*setOtp\(nextOtp\)/);
});

test('an expired, removed, or unavailable start time releases email verification and pending responses',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../src/pages/BookingRequestPage.tsx'),'utf8');
  const expiry=source.slice(source.indexOf('if (!otp || !selectedSlotStartAt || (selectedSlot?.isAvailable'),source.indexOf('}, [otp, selectedSlotStartAt, selectedSlot, availabilityNow]);'));
  assert.match(expiry,/selectedSlot\?\.isAvailable && toTimestamp\(selectedSlotStartAt\) > availabilityNow/);
  assert.match(source,/return matchingSlot\?\.isAvailable \? matchingSlot : null/);
  assert.match(expiry,/bookingAvailabilityEpochRef\.current\+\+/);
  assert.match(expiry,/setOtp\(null\);setOtpCode\(""\);setBookingVerificationToken\(""\)/);
  assert.match(expiry,/setSelectedSlotStartAt\(""\)/);
});

require('tsx/cjs');
require.extensions['.css']=()=>{};
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const React=require('react');
global.React=React;
const {renderToStaticMarkup}=require('react-dom/server');
const {getVisibleBookingSlots,blockBookingSubmissionDuringRefresh,canContinueBooking,shouldShowStandaloneSelectedTime,getBookingSummarySelectionLabel,getBookingSummaryTotalLabel,CustomerBookingAvailabilityHeader,CustomerBookingSlots,CustomerResourceSchedulePreview}=require('../src/customer/components/booking/CustomerBookingView.tsx');

const earlier=[{startAt:'2026-11-28T10:00:00.000Z',endAt:'2026-11-28T10:30:00.000Z',isAvailable:true}];
const refreshed=[{startAt:'2026-11-28T10:30:00.000Z',endAt:'2026-11-28T11:00:00.000Z',isAvailable:true}];

test('slot refresh retains the last resolved list until the new response replaces it',()=>{
 assert.deepEqual(getVisibleBookingSlots([],earlier,true),earlier);
 assert.deepEqual(getVisibleBookingSlots(refreshed,earlier,false),refreshed);
 assert.deepEqual(getVisibleBookingSlots([],earlier,false),[]);
 assert.deepEqual(getVisibleBookingSlots([],[],true),[]);
});

test('refresh status sits opposite Available times and retained buttons stay busy and disabled without an overlay',()=>{
 const html=renderToStaticMarkup(React.createElement(CustomerBookingSlots,{slots:earlier,loading:true,hasPreviousSlots:true,locked:false,selectedSlot:null,onSelect(){}}));
 assert.match(html,/role="group" aria-label="Available start times" aria-busy="true" aria-disabled="true"/);
 assert.match(html,/disabled=""/);
 assert.match(html,/<button/);
 assert.doesNotMatch(html,/refresh-overlay/);
 const header=renderToStaticMarkup(React.createElement(CustomerBookingAvailabilityHeader,{refreshing:true}));
 assert.match(header,/Available times/);
 assert.match(header,/role="status" aria-live="polite"/);
 assert.match(header,/Updating/);
 assert.match(header,/lucide-loader-circle/);
 assert.match(header,/customer-booking-times-header/);
 assert.ok(header.indexOf('Available times')<header.indexOf('Updating'));
 const settled=renderToStaticMarkup(React.createElement(CustomerBookingAvailabilityHeader,{refreshing:false}));
 assert.doesNotMatch(settled,/Updating|role="status"/);
});

test('first-load and completed-empty states remain distinct without a stale-list overlay',()=>{
 const firstLoad=renderToStaticMarkup(React.createElement(CustomerBookingSlots,{slots:[],loading:true,hasPreviousSlots:false,locked:false,selectedSlot:null,onSelect(){}}));
 const empty=renderToStaticMarkup(React.createElement(CustomerBookingSlots,{slots:[],loading:false,hasPreviousSlots:false,locked:false,selectedSlot:null,onSelect(){}}));
 assert.equal(firstLoad,'');
 assert.match(empty,/No available times for this date/);
 assert.doesNotMatch(empty,/role="status"/);
 assert.equal(shouldShowStandaloneSelectedTime(true,false),true);
 assert.equal(shouldShowStandaloneSelectedTime(false,false),false);
 assert.equal(shouldShowStandaloneSelectedTime(true,true),false);
});

test('refresh blocks both the continue action and native form submission',()=>{
 const ready={submitting:false,hasCatalog:true,hasVendorServices:true,hasSelectedSlot:true,hasSelectedService:true};
 assert.equal(canContinueBooking({...ready,slotsLoading:true}),false);
 assert.equal(canContinueBooking({...ready,slotsLoading:false}),true);
 let prevented=0;
 const event={preventDefault(){prevented+=1;}};
 assert.equal(blockBookingSubmissionDuringRefresh(true,event),true);
 assert.equal(prevented,1);
 assert.equal(blockBookingSubmissionDuringRefresh(false,event),false);
 assert.equal(prevented,1);
 const viewSource=fs.readFileSync(path.join(__dirname,'../src/customer/components/booking/CustomerBookingView.tsx'),'utf8');
 assert.equal((viewSource.match(/onSubmit=\{submitWhenSlotsReady\}/g)||[]).length,2);
 assert.match(viewSource,/disabled=\{m\.submitting \|\| m\.slotsLoading \|\| m\.otpCode\.length !== 6\}/);
});

test('booking OTP auto-verifies each complete challenge once before booking submission',()=>{
 const view=fs.readFileSync(path.join(__dirname,'../src/customer/components/booking/CustomerBookingView.tsx'),'utf8');
 assert.match(view,/onVerify=\{\(\) => m\.handleSubmit\(\)\}/);
 assert.match(view,/verificationKey=\{m\.otp\?\.otpId \?\? ""\}/);
 const page=fs.readFileSync(path.join(__dirname,'../src/pages/BookingRequestPage.tsx'),'utf8');
 const verify=page.indexOf('/booking-otp/verify');
 const create=page.indexOf('continueAfterVerification(verified.bookingVerificationToken)',verify);
 assert.ok(verify>=0&&create>verify,'booking creation follows successful OTP verification');
});

test('refresh spinner respects reduced motion and schedule preview has responsive resource rows',()=>{
 const css=fs.readFileSync(path.join(__dirname,'../src/customer/customer-theme.css'),'utf8');
 assert.match(css,/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*customer-booking-refresh-status svg\s*\{\s*animation:\s*none;/s);
 assert.match(css,/\.customer-booking-times-header\s*\{[^}]*justify-content:\s*space-between;/s);
 assert.match(css,/\.customer-booking-duration-summary\s*\{[^}]*margin-block:\s*18px 0;/s);
 assert.match(css,/customer-mobile-web \.booking-scheduling-panel > \.customer-booking-duration-summary \{ margin: 18px 0 0; \}/);
 assert.match(css,/\.customer-booking-time-badge\s*\{/);
 assert.match(css,/@media\s*\(max-width:\s*520px\)/);
 const preview=renderToStaticMarkup(React.createElement(CustomerResourceSchedulePreview,{mode:'sequential',segments:[{label:'Court 1',startsAt:earlier[0].startAt,endsAt:earlier[0].endAt},{label:'Court 2',startsAt:refreshed[0].startAt,endsAt:refreshed[0].endAt}]}));
 assert.match(preview,/Back-to-back schedule/);
 assert.match(preview,/Court 1/);
 assert.match(preview,/Court 2/);
 assert.match(preview,/customer-booking-time-badge/);
});

test('multi-service schedule preview follows available times and precedes contact fields',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../src/customer/components/booking/CustomerBookingView.tsx'),'utf8');
 const modeOptions=source.indexOf('<h2>How would you like to schedule your visit?</h2>');
 const durationSummary=source.indexOf('className="customer-booking-duration-summary"');
 const availability=source.indexOf('<CustomerBookingAvailabilityHeader');
 const slotGrid=source.indexOf('<CustomerBookingSlots');
 const schedulePreview=source.indexOf('<CustomerResourceSchedulePreview mode=',slotGrid);
 const contactFields=source.indexOf('htmlFor="booking-customer-name"');
 assert.ok(modeOptions>=0&&durationSummary>modeOptions,'execution options and duration summary remain together above available times');
 assert.ok(availability>durationSummary&&slotGrid>availability,'available-time header and slots follow the timing controls');
 assert.ok(schedulePreview>slotGrid&&contactFields>schedulePreview,'the schedule preview appears after available times and before contact fields');
 const previewMount=source.slice(schedulePreview,contactFields);
 assert.match(previewMount,/^<CustomerResourceSchedulePreview mode=/);
 assert.doesNotMatch(previewMount,/<Card[^>]*customer-booking-schedule-card/,'the colored preview is not nested in a second card');
});

test('booking summary reports actual selections and keeps V4 price pending vendor review',()=>{
 assert.equal(getBookingSummarySelectionLabel(true,2,1),'2 selections');
 assert.equal(getBookingSummarySelectionLabel(true,1,2),'1 selection');
 assert.equal(getBookingSummarySelectionLabel(false,2,2),'2 services');
 assert.equal(getBookingSummarySelectionLabel(true,0,0),'Choose services');
 assert.equal(getBookingSummaryTotalLabel(true,'₱2,700.00','ready'),'₱2,700.00');
 assert.equal(getBookingSummaryTotalLabel(true,'','loading'),'Calculating price…');
 assert.equal(getBookingSummaryTotalLabel(true,'','error'),'Price unavailable');
 assert.equal(getBookingSummaryTotalLabel(true,'','idle'),'Complete selections to see price');
 assert.equal(getBookingSummaryTotalLabel(false,'₱450.00'),'₱450.00');
 const view=fs.readFileSync(path.join(__dirname,'../src/customer/components/booking/CustomerBookingView.tsx'),'utf8');
 assert.match(view,/getBookingSummarySelectionLabel\(m\.resourceMode,m\.resourceSelectionCount,m\.selectedBundleServices\.length\)/);
 assert.match(view,/m\.resourceQuoteRows\.map\(row => \(\{ key: row\.serviceId, name: row\.serviceName, detail: getResourceQuoteRowAmountLabel\(/,'resource service rows use quote lines');
 assert.match(view,/amount\(m\.resourceQuoteTotalCents!,m\.resourceQuoteCurrency\)/,'the summary and sticky footer show the server total when ready');
 assert.match(view,/customer-booking-quote-retry/);
 assert.doesNotMatch(view,/Amount confirmed by vendor/);
 const selectionView=fs.readFileSync(path.join(__dirname,'../src/customer/components/booking/CustomerResourceSelectionView.tsx'),'utf8');
 assert.match(selectionView,/Any required payment proof is reviewed separately/);
 assert.doesNotMatch(selectionView,/Amount confirmed by vendor/);
});

test('Customer drawers use gesture-aware bottom and side directions with nested stacking',()=>{
 const css=fs.readFileSync(path.join(__dirname,'../src/customer/customer-theme.css'),'utf8');
 const drawer=fs.readFileSync(path.join(__dirname,'../src/customer/components/shadcn/drawer.tsx'),'utf8');
 assert.match(drawer,/@base-ui\/react\/drawer/);
 assert.match(drawer,/return mobile \? "down" : "right"/);
 assert.match(drawer,/DrawerPrimitive\.(Portal|Viewport|Popup|Content)/);
 assert.match(css,/\[data-slot="customer-drawer-popup"\]\[data-starting-style\]/);
 assert.match(css,/\[data-slot="customer-drawer-popup"\]\[data-ending-style\]/);
 assert.match(css,/\[data-slot="customer-drawer-popup"\]\[data-nested-drawer-open\]/);
 assert.match(css,/html\[data-customer-theme\] body \{[^}]*position: relative;/);
 assert.match(css,/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\[data-slot="customer-drawer-popup"\]/);
 for(const file of ['components/vendor/ResponsiveDrawer.tsx','components/details/ControlledDrawer.tsx','components/security/PersonalInfoDrawer.tsx','components/booking/CustomerBookingView.tsx','pages/CustomerJoinEntryPage.tsx']){
   const source=fs.readFileSync(path.join(__dirname,'../src/customer',file),'utf8');
   assert.doesNotMatch(source,/shadcn\/sheet/,`${file} must use the real Drawer foundation`);
 }
});

test('payment QR is centered with a 600px desktop maximum and Customer selection details stay grouped',()=>{
 const css=fs.readFileSync(path.join(__dirname,'../src/customer/customer-theme.css'),'utf8');
 assert.match(css,/\.customer-payment-qr\s*\{[^}]*display:\s*block;[^}]*width:\s*100%;[^}]*max-width:\s*600px;[^}]*margin-inline:\s*auto;/s);
 assert.match(css,/\.customer-booking-selection-service\s*\{[^}]*border-radius:/s);
 assert.match(css,/\.customer-booking-resource-detail\s*\{[^}]*background:\s*var\(--secondary\)/s);
});

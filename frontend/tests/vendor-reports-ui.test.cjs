require('tsx/cjs');
const test=require('node:test');
const assert=require('node:assert/strict');
const React=require('react');
const {renderToStaticMarkup}=require('react-dom/server');
const {QueryClient,QueryClientProvider}=require('@tanstack/react-query');
global.React=React;
const {getVendorReportsSummary,locationLocalDate,reportRange,shiftReportDate}=require('../src/api/vendorReports.ts');
const {VendorReportsSummary,VendorReportsError}=require('../src/vendor/VendorReportsSummary.tsx');

test('report dates use the location calendar and submit an exclusive end day',()=>{
 assert.equal(locationLocalDate(new Date('2026-11-29T17:00:00Z'),'Asia/Manila'),'2026-11-30');
 assert.deepEqual(reportRange('2026-11-24','2026-11-30'),{from:'2026-11-24',to:'2026-12-01'});
 assert.equal(shiftReportDate('2026-12-31',1),'2027-01-01');
 assert.throws(()=>reportRange('2026-11-30','2026-11-29'),/1 to 90/);
 assert.throws(()=>reportRange('2026-01-01','2026-04-01'),/1 to 90/);
 assert.throws(()=>reportRange('2026-02-30','2026-03-01'),/1 to 90/);
});

test('report API scopes location and dates and rejects mismatched cached data',async()=>{
 const original=global.fetch;const urls=[];
 const range={from:'2026-11-24',to:'2026-12-01'};
 const base={scope:{tenantSlug:'berdugo',locationSlug:'ayala',timezone:'Asia/Manila'},...range,asOf:'2026-11-30T00:00:00Z',daily:[],totals:{queueTicketsServed:0,queueServicesCompleted:0,bookingRequestsCreated:0,bookingsActiveConfirmedForScheduledDate:0,bookingsCompletedForScheduledDate:0}};
 let result=base;
 global.fetch=async(url)=>{urls.push(String(url));return {ok:true,status:200,json:async()=>result};};
 try{
  assert.deepEqual(await getVendorReportsSummary('token','berdugo','ayala',range),base);
  assert.match(urls[0],/\/vendor\/tenant\/berdugo\/reports\/summary\?location=ayala&from=2026-11-24&to=2026-12-01/);
  result={...base,scope:{...base.scope,locationSlug:'other'}};
  await assert.rejects(getVendorReportsSummary('token','berdugo','ayala',range),/does not match/);
 }finally{global.fetch=original;}
});

test('historical cards distinguish queue events, booking creation, and current scheduled status',()=>{
 const today=locationLocalDate(new Date(),'Asia/Manila'),from=shiftReportDate(today,-6),to=shiftReportDate(today,1);
 const totals={queueTicketsServed:9,queueServicesCompleted:7,bookingRequestsCreated:4,bookingsActiveConfirmedForScheduledDate:2,bookingsCompletedForScheduledDate:1};
 const summary={scope:{tenantSlug:'berdugo',locationSlug:'ayala',timezone:'Asia/Manila'},from,to,asOf:new Date().toISOString(),daily:[{date:today,...totals}],totals};
 const client=new QueryClient();client.setQueryData(['vendor-reports-summary','berdugo','ayala',from,to],summary);
 const html=renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(VendorReportsSummary,{token:'token',tenantSlug:'berdugo',locationSlug:'ayala',locationName:'Ayala',timezone:'Asia/Manila'})));
 for(const label of ['Queue tickets served','Queue services completed','Booking requests created','Currently confirmed bookings','Completed bookings','Daily counts','Through (inclusive)'])assert.ok(html.includes(label),`Missing ${label}`);
 assert.match(html,/Current status; grouped by scheduled date/);
 assert.match(html,/Dates use Asia\/Manila/);
 assert.doesNotMatch(html,/No activity in this range/);
});

test('empty and loading reports remain explicit without showing another location’s cached counts',()=>{
 const today=locationLocalDate(new Date(),'Asia/Manila'),from=shiftReportDate(today,-6),to=shiftReportDate(today,1);
 const zeros={queueTicketsServed:0,queueServicesCompleted:0,bookingRequestsCreated:0,bookingsActiveConfirmedForScheduledDate:0,bookingsCompletedForScheduledDate:0};
 const client=new QueryClient();
 client.setQueryData(['vendor-reports-summary','berdugo','ayala',from,to],{scope:{tenantSlug:'berdugo',locationSlug:'ayala',timezone:'Asia/Manila'},from,to,asOf:new Date().toISOString(),daily:[{date:today,...zeros}],totals:zeros});
 const render=locationSlug=>renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(VendorReportsSummary,{token:'token',tenantSlug:'berdugo',locationSlug,locationName:locationSlug,timezone:'Asia/Manila'})));
 assert.match(render('ayala'),/No activity in this range/);
 const other=render('main');assert.match(other,/Loading historical activity/);assert.doesNotMatch(other,/No activity in this range/);
});

test('a failed report offers an accessible retry action',()=>{
 const html=renderToStaticMarkup(React.createElement(VendorReportsError,{onRetry:()=>{}}));
 assert.match(html,/Could not load this report/);assert.match(html,/Retry report/);assert.doesNotMatch(html,/No activity in this range/);
});

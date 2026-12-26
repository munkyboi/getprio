require('tsx/cjs');
const test=require('node:test');
const assert=require('node:assert/strict');
const React=require('react');
const {renderToStaticMarkup}=require('react-dom/server');
const {QueryClient,QueryClientProvider,QueryObserver}=require('@tanstack/react-query');
global.React=React;
const {getVendorReportsSummary,locationLocalDate,reportRange,shiftReportDate}=require('../src/api/vendorReports.ts');
const {VendorReportsSummary,VendorReportsError,requestVendorReportRange,recentReportDays}=require('../src/vendor/VendorReportsSummary.tsx');

test('recent report presets use the location date when selected, including after midnight',()=>{
 const before=new Date('2026-11-30T15:59:59Z');
 const after=new Date('2026-11-30T16:00:00Z');
 assert.deepEqual(recentReportDays(7,'Asia/Manila',before),{from:'2026-11-24',through:'2026-11-30'});
 assert.deepEqual(recentReportDays(7,'Asia/Manila',after),{from:'2026-11-25',through:'2026-12-01'});
 assert.deepEqual(recentReportDays(30,'Asia/Manila',after),{from:'2026-11-02',through:'2026-12-01'});
 assert.deepEqual(recentReportDays(7,'America/New_York',after),{from:'2026-11-24',through:'2026-11-30'});
});

test('submitting an already applied range refreshes once and a different range fetches through its new query key',async()=>{
 const applied={from:'2026-11-24',to:'2026-12-01'};
 const next={from:'2026-11-01',to:'2026-12-01'};
 const inFlight={current:null};
 const appliedChanges=[];
 let refreshes=0,finishRefresh;
 const refetch=()=>{refreshes++;return new Promise(resolve=>{finishRefresh=resolve;});};
 const submit=(range,fetching=false)=>requestVendorReportRange(range,applied,fetching,inFlight,range=>appliedChanges.push(range),refetch);
 submit({...applied});
 assert.equal(refreshes,1);
 submit({...applied});
 assert.equal(refreshes,1,'a repeated click while refreshing must not restart the request');
 assert.deepEqual(appliedChanges,[]);
 finishRefresh();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(inFlight.current,null);
 submit({...applied});
 assert.equal(refreshes,2,'the same dates can be refreshed again after the first request settles');
 finishRefresh();
 await new Promise(resolve=>setImmediate(resolve));
 submit(next);
 assert.deepEqual(appliedChanges,[next]);
 assert.equal(refreshes,2,'a new range relies on its new scoped query key rather than refetching the old one');
 submit({...applied},true);
 assert.equal(refreshes,2,'an already fetching report is not restarted');
});

test('reselecting the current range revalidates warm counts without touching another location',async()=>{
 const range={from:'2026-11-24',to:'2026-12-01'};
 const key=['vendor-reports-summary','berdugo','ayala',range.from,range.to];
 const otherKey=['vendor-reports-summary','berdugo','other',range.from,range.to];
 const client=new QueryClient({defaultOptions:{queries:{staleTime:60_000}}});
 client.setQueryData(key,{queueTicketsServed:0});
 client.setQueryData(otherKey,{queueTicketsServed:8});
 const observer=new QueryObserver(client,{queryKey:key,queryFn:async()=>({queueTicketsServed:3}),staleTime:60_000});
 const unsubscribe=observer.subscribe(()=>{});
 let refreshed;
 requestVendorReportRange(range,range,false,{current:null},()=>assert.fail('the applied range must stay selected'),()=>{
  refreshed=observer.refetch();
  return refreshed;
 });
 await refreshed;
 assert.deepEqual(client.getQueryData(key),{queueTicketsServed:3});
 assert.deepEqual(client.getQueryData(otherKey),{queueTicketsServed:8});
 unsubscribe();
});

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

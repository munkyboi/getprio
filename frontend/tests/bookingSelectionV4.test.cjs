require('tsx/cjs');require.extensions['.css']=()=>{};
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
global.React=React;
const {MantineProvider}=require('@mantine/core');
const Editor=require('../src/components/BookingSelectionEditorV4.tsx').default;
const bookingPage=require('../src/pages/BookingRequestPage.tsx');
const service={id:'1',slug:'court',name:'Court rental',assignment:'named',resourceReady:true,quantityMax:1,duration:{baseMinutes:60,minCount:1,maxCount:8,stepCount:1,defaultCount:1,visible:true,version:'a'.repeat(64)},resources:[{id:'court1',name:'Court 1',enabled:true},{id:'court2',name:'Court 2',enabled:false}],extras:[],manualPaymentRequired:false};
test('selected count and resource survive refreshed catalog props; only administrative disabling is represented',()=>{
 const value=[{serviceSelectionId:'root',serviceId:'1',resources:[{resourceSelectionId:'resource',resourceMemberId:'court1',quantity:1,durationCount:3,durationVersion:'a'.repeat(64),extras:[]}]}],before=JSON.stringify(value);let changed=0;
 for(const version of ['v1','v2']){const html=renderToStaticMarkup(React.createElement(MantineProvider,null,React.createElement(Editor,{catalog:{contractVersion:4,enabled:true,catalogVersion:version,services:[service]},value,onChange:()=>changed++})));assert.match(html,/Court 1/);assert.match(html,/value="3"/);assert.match(html,/Duration count/);assert.match(html,/Amount confirmed by vendor/);}
 assert.equal(JSON.stringify(value),before);assert.equal(changed,0);
});
test('optional presentation receives controller actions while default remains independent',()=>{
 const value=[{serviceSelectionId:'root',serviceId:'1',resources:[{resourceSelectionId:'resource',resourceMemberId:'court1',quantity:1,durationCount:3,durationVersion:'a'.repeat(64),extras:[]}]}];let model,changed;
 renderToStaticMarkup(React.createElement(Editor,{catalog:{contractVersion:4,enabled:true,catalogVersion:'v1',services:[service]},value,onChange:next=>{changed=next},renderPresentation:m=>{model=m;return React.createElement('span',null,'customer')}}));
 model.updateResource('1','resource',{...value[0].resources[0],durationCount:4});
 assert.equal(changed[0].resources[0].durationCount,4);assert.equal(value[0].resources[0].durationCount,3);
 model.toggleService(service,false);assert.deepEqual(changed,[]);
});
const resource=(id,member,count)=>({resourceSelectionId:id,resourceMemberId:member,quantity:1,durationCount:count,durationVersion:'a'.repeat(64),extras:[]});
const twoCourts={...service,resources:[{id:'court1',name:'Court 1',enabled:true},{id:'court2',name:'Court 2',enabled:true}]};
function editorModel(value,executionMode,onChange){let model;renderToStaticMarkup(React.createElement(MantineProvider,null,React.createElement(Editor,{catalog:{contractVersion:4,enabled:true,catalogVersion:'v1',services:[twoCourts,{...service,id:'2',slug:'lesson',name:'Lesson'}]},value,executionMode,onChange,renderPresentation:m=>{model=m;return React.createElement('span',null,'customer')}})));return model;}
test('parallel duration edits synchronize only resources in the same service and retain policy version',()=>{
 const value=[{serviceSelectionId:'court-root',serviceId:'1',resources:[resource('court-1','court1',3),resource('court-2','court2',1)]},{serviceSelectionId:'lesson-root',serviceId:'2',resources:[resource('lesson-1','court1',5)]}];let changed;
 const model=editorModel(value,'parallel',next=>{changed=next;});
 model.updateResource('1','court-2',{...value[0].resources[1],durationCount:4});
 assert.deepEqual(changed[0].resources.map(item=>item.durationCount),[4,4]);
 assert.deepEqual(changed[0].resources.map(item=>item.durationVersion),['a'.repeat(64),'a'.repeat(64)]);
 assert.equal(changed[1].resources[0].durationCount,5);
});
test('resource quote accepts only the current server total for the selected services and mode',()=>{
 const {isValidResourceBookingPriceQuote,createResourceBookingQuoteKey}=bookingPage;
 const quote={contractVersion:4,catalogVersion:'catalog-1',currency:'PHP',totalCents:270000,lines:[{serviceId:'1',pricingBasis:'per_selected_resource_duration_unit',unitPriceAmountCents:45000,amountCents:270000,resources:[{resourceSelectionId:'court-1',resourceMemberName:'Court 1',quantity:1,durationCount:3,amountCents:135000,extras:[]},{resourceSelectionId:'court-2',resourceMemberName:'Court 2',quantity:1,durationCount:3,amountCents:135000,extras:[]}]}]};
 assert.equal(isValidResourceBookingPriceQuote(quote,'catalog-1',['1']),true);
 assert.equal(quote.totalCents,270000,'two courts for three 60-minute units display the server quote of ₱2,700');
 assert.equal(isValidResourceBookingPriceQuote({...quote,totalCents:45000},'catalog-1',['1']),false,'a mismatched total is not accepted');
 assert.equal(isValidResourceBookingPriceQuote(quote,'catalog-old',['1']),false,'a quote for a stale catalog is not accepted');
 const key={tenantSlug:'vendor',locationSlug:'main',catalogVersion:'catalog-1',serviceSelections:[{serviceSelectionId:'root',serviceId:'1',resources:[resource('court-1','court1',3)]}],executionMode:'parallel'};
 assert.notEqual(createResourceBookingQuoteKey(key),createResourceBookingQuoteKey({...key,executionMode:'sequential'}));
 assert.notEqual(createResourceBookingQuoteKey(key),createResourceBookingQuoteKey({...key,locationSlug:'other'}));
 assert.notEqual(createResourceBookingQuoteKey(key),createResourceBookingQuoteKey({...key,serviceSelections:[{...key.serviceSelections[0],resources:[resource('court-1','court1',2)]}]}));
 const source=fs.readFileSync(require.resolve('../src/pages/BookingRequestPage.tsx'),'utf8');
 assert.match(source,/apiRequest<BookingResourcePriceQuoteV4>\("\/account\/bookings\/resource-quote"/);
 assert.match(source,/signal:controller\.signal/,'stale quote requests are abortable');
 assert.match(source,/setResourceQuoteState\(\{status:"ready",key:resourceQuoteRequestKey,quote\}\)/);
 assert.match(source,/resourceQuoteRows:selectedResourceQuoteRows/);
 assert.match(source,/resourceQuoteTotalCents:currentResourceQuote\?\.totalCents/);
 assert.doesNotMatch(source,/payableAmountCents.*resourceQuote|resourceQuote.*payableAmountCents/,'resource prices do not use the ordinary amount calculation');
});
test('new resource added to an already synchronized parallel service inherits the current count',()=>{
 const value=[{serviceSelectionId:'court-root',serviceId:'1',resources:[resource('court-1','court1',3)]}];let changed;
 const model=editorModel(value,'parallel',next=>{changed=next;});
 model.selectMembers(twoCourts,['court1','court2']);
 assert.deepEqual(changed[0].resources.map(item=>item.durationCount),[3,3]);
 assert.equal(changed[0].resources[0].resourceSelectionId,'court-1');
 assert.notEqual(changed[0].resources[1].resourceSelectionId,'court-1');
});
test('back-to-back resource duration counts remain independently editable',()=>{
 const value=[{serviceSelectionId:'court-root',serviceId:'1',resources:[resource('court-1','court1',3),resource('court-2','court2',1)]}];let changed;
 const model=editorModel(value,'sequential',next=>{changed=next;});
 model.updateResource('1','court-1',{...value[0].resources[0],durationCount:4});
 assert.deepEqual(changed[0].resources.map(item=>item.durationCount),[4,1]);
});
test('resource slot lookup waits for each selected service to have its required member selection',()=>{
 const named={contractVersion:4,enabled:true,resourceServiceIds:['1'],resourceServiceSlugs:['court'],services:[service]};
 const incomplete=[{serviceSelectionId:'root',serviceId:'1',resources:[]}];
 const complete=[{serviceSelectionId:'root',serviceId:'1',resources:[resource('court-one','court1',1)]}];
 const missingMember=[{serviceSelectionId:'root',serviceId:'1',resources:[resource('court-one',null,1)]}];
 assert.equal(bookingPage.isCompleteCustomerBookingSelection(named,incomplete),false);
 assert.equal(bookingPage.isCompleteCustomerBookingSelection(named,missingMember),false);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,named,incomplete),false);
 assert.equal(bookingPage.isCompleteCustomerBookingSelection(named,complete),true);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,named,complete),true);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(false,named,incomplete),true);
});
test('required named add-ons need an available catalog service and a valid selected member',()=>{
 const parent={...twoCourts,extras:[{serviceId:'2',required:true}]};
 const extra={...service,id:'2',slug:'shoe-rental',assignment:'named',resources:[{id:'extra-1',name:'Shoes',enabled:true}]};
 const catalog={contractVersion:4,enabled:true,resourceServiceIds:['1'],services:[parent,extra]};
 const root={serviceSelectionId:'court-root',serviceId:'1',resources:[{...resource('court-1','court1',1),extras:[]}]};
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,catalog,[root]),false);
 const incompleteExtra={...resource('court-1','court1',1),extras:[{extraSelectionId:'shoe-choice',serviceId:'2',quantity:1,durationCount:1,durationVersion:'a'.repeat(64),resourceMemberIds:[]}]};
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,{...catalog,services:[parent]},[{...root,resources:[incompleteExtra]}]),false);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,{...catalog,services:[parent,{...extra,resourceReady:false}]},[{...root,resources:[{...incompleteExtra,extras:[{...incompleteExtra.extras[0],resourceMemberIds:['extra-1']}]}]}]),false);
 const automaticExtra={...extra,assignment:'automatic',resources:[]};
 const automaticChoice={extraSelectionId:'auto-extra',serviceId:'2',quantity:1,durationCount:1,durationVersion:'a'.repeat(64)};
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,{...catalog,services:[parent,{...automaticExtra,resourceReady:false}]},[{...root,resources:[{...resource('court-1','court1',1),extras:[automaticChoice]}]}]),false);
 root.resources[0].extras=[{extraSelectionId:'shoe-choice',serviceId:'2',quantity:1,durationCount:1,durationVersion:'a'.repeat(64),resourceMemberIds:['extra-1']}];
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,catalog,[root]),true);
 const optionalParent={...twoCourts,extras:[{serviceId:'missing-optional',required:false}]};
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,{...catalog,services:[optionalParent,extra]},[{...root,resources:[{...resource('court-1','court1',1),extras:[]}]}]),true);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,{...catalog,services:[parent,automaticExtra]},[{...root,resources:[{...resource('court-1','court1',1),extras:[automaticChoice]}]}]),true);
});
test('booking tabs are shown only when both service flows are available',()=>{
 const catalog={contractVersion:4,enabled:true,resourceServiceIds:['1'],resourceServiceSlugs:['court'],services:[service]};
 assert.deepEqual(bookingPage.getCustomerBookingFlowAvailability(catalog,[{slug:'court'},{slug:'massage'}]),{showTabs:true,resourceOnly:false});
 assert.deepEqual(bookingPage.getCustomerBookingFlowAvailability(catalog,[{slug:'court'}]),{showTabs:false,resourceOnly:true});
 assert.deepEqual(bookingPage.getCustomerBookingFlowAvailability({...catalog,enabled:false},[{slug:'massage'}]),{showTabs:false,resourceOnly:false});
 const view=fs.readFileSync(require.resolve('../src/customer/components/booking/CustomerBookingView.tsx'),'utf8');
 assert.match(view,/<TabsTrigger value="resources"[^>]*>\s*Services\s*<\/TabsTrigger>/);
 assert.match(view,/<TabsTrigger value="services"[^>]*>\s*Other services\s*<\/TabsTrigger>/);
 assert.match(view,/{m\.showBookingTypeTabs \?/);
});
test('incomplete-selection API validation is distinguished from actionable service errors',()=>{
 assert.equal(bookingPage.isIncompleteSelectionResponse({code:'INVALID_SELECTION_PLAN',message:'Each service needs a valid selection identity and resource selections.'}),true);
 assert.equal(bookingPage.isIncompleteSelectionResponse({code:'BOOKING_TIME_UNAVAILABLE',message:'That time is unavailable.'}),false);
 const source=fs.readFileSync(require.resolve('../src/pages/BookingRequestPage.tsx'),'utf8');
 const gate=source.indexOf('if (!canRequestCustomerBookingSlots(resourceMode, resourceCatalog, resourceSelections, resourceExecutionMode))');
 const request=source.indexOf('"/account/bookings/resource-slots"');
 assert.ok(gate>=0&&request>gate,'resource slot request must follow its completeness gate');
 const edit=source.slice(source.indexOf('const changeResourceSelections='),source.indexOf('\n\n  useEffect',source.indexOf('const changeResourceSelections=')));
 assert.match(edit,/setResourceSelectionError\(""\)/,'editing the selections clears only the incomplete-selection notice');
 const selectionView=fs.readFileSync(require.resolve('../src/customer/components/booking/CustomerResourceSelectionView.tsx'),'utf8');
 assert.doesNotMatch(selectionView,/<FieldLegend>[^<]*resources?\b/i);
 assert.doesNotMatch(selectionView,/This service needs resource setup/i);
});
test('reused named members block simultaneous quotes and slots but may be reused in separate sequential services',()=>{
 const catalog={contractVersion:4,enabled:true,resourceServiceIds:['1','2'],services:[twoCourts,{...service,id:'2',name:'Massage',resources:twoCourts.resources}]};
 const selections=[
  {serviceSelectionId:'first',serviceId:'1',resources:[resource('first-r','court1',1)]},
  {serviceSelectionId:'second',serviceId:'2',resources:[resource('second-r','court1',3)]},
 ];
 const {findBookingNamedMemberConflict}=require('../src/components/BookingSelectionEditorV4.tsx');
 const conflict=findBookingNamedMemberConflict(catalog,selections,'parallel');
 assert.deepEqual({memberId:conflict.memberId,sameService:conflict.sameService,otherServiceName:conflict.otherServiceName},{memberId:'court1',sameService:false,otherServiceName:'Massage'});
 assert.match(bookingPage.getBookingNamedMemberConflictMessage(conflict),/schedule the services back-to-back/);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,catalog,selections,'parallel'),false);
 assert.equal(findBookingNamedMemberConflict(catalog,selections,'sequential'),null);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,catalog,selections,'sequential'),true);
 const withinService=[{serviceSelectionId:'first',serviceId:'1',resources:[resource('first-r','court1',1),resource('same-r','court1',1)]}];
 assert.equal(findBookingNamedMemberConflict(catalog,withinService,'sequential').sameService,true);
 assert.equal(bookingPage.canRequestCustomerBookingSlots(true,catalog,withinService,'sequential'),false);
});
test('parallel choices lock an occupied member, back-to-back allows reuse, and checked choices can be removed',()=>{
 const first={serviceSelectionId:'first',serviceId:'1',resources:[resource('first-r','court1',1)]};
 const second={serviceSelectionId:'second',serviceId:'2',resources:[]};
 let changed;
 const parallel=editorModel([first,second],'parallel',next=>{changed=next;});
 assert.equal(parallel.isMemberOccupied('2','court1'),true);
 parallel.selectMembers({...service,id:'2'},['court1']);
 assert.deepEqual(changed[1].resources,[],'controller rejects an occupied choice even if a UI sends it');
 parallel.selectMembers(twoCourts,[]);
 assert.deepEqual(changed[0].resources,[],'the selected option remains removable');
 const sequential=editorModel([first,second],'sequential',next=>{changed=next;});
 assert.equal(sequential.isMemberOccupied('2','court1'),false);
 sequential.selectMembers({...service,id:'2'},['court1']);
 assert.equal(changed[1].resources[0].resourceMemberId,'court1');
});
test('named add-ons share occupancy with their service stage',()=>{
 const first={serviceSelectionId:'first',serviceId:'1',resources:[resource('first-r','court1',1)]};
 const extra={extraSelectionId:'extra',serviceId:'3',quantity:1,durationCount:1,durationVersion:'a'.repeat(64),resourceMemberIds:[]};
 const second={serviceSelectionId:'second',serviceId:'2',resources:[{...resource('second-r','court2',1),extras:[extra]}]};
 let changed;
 const model=editorModel([first,second],'parallel',next=>{changed=next;});
 assert.equal(model.isMemberOccupied('2','court1'),true);
 model.updateExtra('2',second.resources[0],{...extra,resourceMemberIds:['court1'],quantity:1});
 assert.deepEqual(changed[1].resources[0].extras[0].resourceMemberIds,[]);
 assert.equal(changed[1].resources[0].extras[0].quantity,0);
 const within=editorModel([{...second,resources:[{...second.resources[0],resourceMemberId:'court1'}]}],'sequential',next=>{changed=next;});
 assert.equal(within.isMemberOccupied('2','court1'),true);
 within.updateExtra('2',{...second.resources[0],resourceMemberId:'court1'},{...extra,resourceMemberIds:['court1'],quantity:1});
 assert.deepEqual(changed[0].resources[0].extras[0].resourceMemberIds,[]);
});
test('slot duplicate errors remain selection feedback and edits clear stale global errors',()=>{
 assert.equal(bookingPage.isNamedMemberDuplicateResponse({code:'NAMED_RESOURCE_DUPLICATE'}),true);
 assert.equal(bookingPage.isNamedMemberDuplicateResponse({code:'BOOKING_PRICE_UNAVAILABLE'}),false);
 const source=fs.readFileSync(require.resolve('../src/pages/BookingRequestPage.tsx'),'utf8');
 const edit=source.slice(source.indexOf('const changeResourceSelections='),source.indexOf('\n\n  useEffect',source.indexOf('const changeResourceSelections=')));
 assert.match(edit,/setResourceSelectionError\(""\);\s*setError\(""\)/);
 assert.match(source,/if \(isNamedMemberDuplicateResponse\(slotError\)\) \{\s*setResourceSelectionError/);
 assert.match(source,/changeResourceExecutionMode: \(value\) => \{[^}]*setResourceSelectionError\(""\); setError\(""\)/);
});
test('back-to-back visit stages start members together and advance by the longest selected duration',()=>{
 const extra={...service,id:'3',name:'Equipment',duration:{...service.duration,baseMinutes:90},resources:[{id:'equipment1',name:'Equipment 1',enabled:true}]};
 const catalog={contractVersion:4,enabled:true,services:[twoCourts,{...service,id:'2',name:'Massage',duration:{...service.duration,baseMinutes:30}},extra]};
 const selections=[
  {serviceSelectionId:'first',serviceId:'1',resources:[
   {...resource('court-1','court1',1),extras:[{extraSelectionId:'extra-1',serviceId:'3',quantity:1,durationCount:1,durationVersion:'a'.repeat(64),resourceMemberIds:['equipment1']}]},
   resource('court-2','court2',2),
  ]},
  {serviceSelectionId:'second',serviceId:'2',resources:[resource('second-r','court1',1)]},
 ];
 const stages=bookingPage.getResourceBookingStageDurations(catalog,selections);
 assert.deepEqual(stages,[120,30]);
 assert.equal(bookingPage.getResourceBookingVisitDurationMinutes(stages,'sequential'),150);
 assert.equal(bookingPage.getResourceBookingVisitDurationMinutes(stages,'parallel'),120);
});
test('selection conflicts do not present a missing vendor price or retry action',()=>{
 const {getBookingSummaryTotalLabel}=require('../src/customer/components/booking/CustomerBookingView.tsx');
 assert.equal(getBookingSummaryTotalLabel(true,'','conflict'),'Change selection to see price');
 assert.equal(getBookingSummaryTotalLabel(true,'','error'),'Price unavailable');
 const page=fs.readFileSync(require.resolve('../src/pages/BookingRequestPage.tsx'),'utf8');
 const view=fs.readFileSync(require.resolve('../src/customer/components/booking/CustomerBookingView.tsx'),'utf8');
 assert.match(page,/resourceSelectionComplete && !resourceNamedMemberConflict/);
 assert.match(page,/resourceQuoteState\.code === "NAMED_RESOURCE_DUPLICATE"/);
 assert.match(view,/m\.resourceQuoteStatus === "conflict"/);
});
test('quote labels distinguish stale, duplicate-member, and real price failures',()=>{
 const {getResourceBookingQuoteStatus:getStatus,getResourceBookingQuoteError:getError}=bookingPage;
 const {getResourceQuoteRowAmountLabel:getRowLabel}=require('../src/customer/components/booking/CustomerBookingView.tsx');
 const loading={status:'loading',key:'old'};
 const duplicate={status:'error',key:'current',code:'NAMED_RESOURCE_DUPLICATE',message:'duplicate'};
 const priceError={status:'error',key:'current',code:'PRICE_UNAVAILABLE',message:'Could not confirm price'};
 assert.equal(getStatus(false,'current',loading),'loading');
 assert.equal(getStatus(false,'current',duplicate),'conflict');
 assert.equal(getStatus(false,'current',priceError),'error');
 assert.equal(getStatus(true,'current',priceError),'conflict');
 assert.equal(getError('Named conflict','conflict',priceError,'current','parallel'),'Named conflict');
 assert.match(getError('','conflict',duplicate,'current','parallel'),/schedule the services back-to-back/);
 assert.match(getError('','conflict',duplicate,'current','sequential'),/within the same service/);
 assert.equal(getError('','error',priceError,'current','parallel'),'Could not confirm price');
 assert.equal(getError('','error',priceError,'old','parallel'),'');
 assert.equal(getRowLabel(null,'PHP','loading'),'Calculating…');
 assert.equal(getRowLabel(null,'PHP','conflict'),'Change selection to see price');
 assert.equal(getRowLabel(null,'PHP','error'),'Price unavailable');
 assert.equal(getRowLabel(null,'PHP','idle'),'Complete selections');
 assert.match(getRowLabel(45000,'PHP','ready'),/450/);
});
test('schedule preview preserves simultaneous named extras and each selected member duration',()=>{
 const extra={...service,id:'extra',name:'Equipment',resources:[{id:'equipment',name:'Equipment A',enabled:true}],duration:{...service.duration,baseMinutes:30}};
 const catalog={contractVersion:4,enabled:true,services:[twoCourts,extra]};
 const leaf={...resource('court-1','court1',2),extras:[{extraSelectionId:'extra-1',serviceId:'extra',quantity:1,durationCount:1,durationVersion:'a'.repeat(64),resourceMemberIds:['equipment']}]};
 const start=Date.parse('2026-12-02T10:00:00Z');
 assert.deepEqual(bookingPage.getResourceScheduleSegments(catalog,twoCourts,leaf,start),[
  {label:'Court rental · Court 1',startsAt:'2026-12-02T10:00:00.000Z',endsAt:'2026-12-02T12:00:00.000Z'},
  {label:'Equipment · Equipment A',startsAt:'2026-12-02T10:00:00.000Z',endsAt:'2026-12-02T10:30:00.000Z'},
 ]);
});
test('submitted route always fetches authoritative booking detail even when POST state already matches',()=>{
 const source=fs.readFileSync(require.resolve('../src/pages/BookingRequestPage.tsx'),'utf8');
 const start=source.indexOf('useEffect(() => {\n    if (!bookingId || !token) return;');
 const end=source.indexOf('}, [bookingId, tenantSlug, token]);',start);
 assert.ok(start>=0&&end>start,'the route-keyed booking detail effect exists');
 const effect=source.slice(start,end);
 assert.match(effect,/apiRequest<CustomerBookingDetailResponse>\(`\/account\/bookings\/\$\{encodeURIComponent\(bookingId\)\}`/);
 assert.match(effect,/setBooking\(data\.booking\)/);
 assert.doesNotMatch(effect,/if \(submittedBookingMatches\)/,'matching POST state must not suppress the authoritative GET');
 assert.doesNotMatch(effect,/setBooking\(null\)/,'keep the useful POST result if the refresh fails');
 assert.match(source,/const submittedBookingMatches = Boolean\(bookingId && booking\?\.id === bookingId && booking\.tenantSlug === tenantSlug\)/,'route rendering still validates the booking identity');
});

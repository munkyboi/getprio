const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {loadModuleWithMocks} = require('./helpers/loadModuleWithMocks.cjs');

const admissionPath = require.resolve('../src/services/resourceBookingPriceAdmission');
const scope = (tenantId, locationId) => ({tenantId, locationId});
const service = {id:'27',name:'Court',slug:'court',durationPolicy:{baseMinutes:60,minCount:1,maxCount:3,stepCount:1,defaultCount:1,visible:true,revision:'2'},
  assignmentPolicy:{mode:'named'},resourceReady:true,quantityMax:2,resourceMembers:[],extras:[]};
const durationVersion = () => createHash('sha256').update(JSON.stringify([service.id,service.durationPolicy])).digest('hex');
const offering = (pricingBasis='flat_per_booking',confirmed=true) => ({service_id:'27',slug:'court',name:'Court',pricing_basis:pricingBasis,
  effective_unit_cents:45000,currency:'PHP',confirmed_basis:confirmed?pricingBasis:null,confirmed_unit_cents:confirmed?45000:null,
  confirmed_currency:confirmed?'PHP':null,confirmed_duration_version:confirmed?durationVersion():null});
const allSource = {NODE_ENV:'production',BOOKING_SELECTION_V4_ENABLED:'1',BOOKING_SELECTION_V4_PRODUCTION_SCOPES:'',
  BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED:'1',BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES:'all_operational_resource'};

async function configured(source, callback) {
  const keys=Object.keys(allSource);
  const prior=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  try {
    for(const key of keys){if(source[key]===undefined)delete process.env[key];else process.env[key]=source[key];}
    await callback();
  } finally {
    for(const [key,value] of Object.entries(prior)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
}

test('general mode is one exact opt-in token; pilot list and default-off remain unchanged',()=>{
  const guard=require('../src/services/resourceBookingPriceAdmission');
  const future=scope('88','99');
  assert.equal(guard.parseScopes(allSource.BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES),null);
  assert.equal(guard.enforcedFor(future,allSource),true);
  assert.equal(guard.enforcedFor(scope('89','100'),allSource),true);
  assert.equal(guard.couldApplyToTenant('89',allSource),true);
  for(const invalid of ['','*','ALL_OPERATIONAL_RESOURCE','all_operational_resource,88:99','all_operational_resource ','88:*','88:99,88:99']){
    const source={...allSource,BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES:invalid};
    assert.equal(guard.enforcedFor(future,source),false,invalid);
    assert.equal(guard.couldApplyToTenant('88',source),false,invalid);
  }
  for(const invalid of [scope('0','99'),scope('088','99'),scope('88','9223372036854775808'),scope('88','99 '),scope('88',undefined)])
    assert.equal(guard.enforcedFor(invalid,allSource),false);
  assert.equal(guard.couldApplyToTenant('088',allSource),false);
  assert.equal(guard.enforcedFor(future,{...allSource,BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED:'0'}),false);
  assert.equal(guard.couldApplyToTenant('88',{...allSource,BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED:'0'}),false);
  assert.equal(guard.enforcedFor(future,{...allSource,BOOKING_SELECTION_V4_PRODUCTION_SCOPES:'6:7'}),false);
  const pilot={...allSource,BOOKING_RESOURCE_PRICE_CONFIRMATION_SCOPES:'6:7'};
  assert.equal(guard.enforcedFor(scope('6','7'),pilot),true);
  assert.equal(guard.enforcedFor(future,pilot),false);
});

test('general mode checks both established and future vendors, preserves confirmed flat/unit and Simple parity',async()=>{
  const states=new Map([['6:7',{type:'resource',row:offering('flat_per_booking')}],
    ['8:9',{type:'resource',row:offering('per_selected_resource_duration_unit')}],
    ['8:10',{type:'resource',row:{...offering('per_selected_resource_duration_unit'),confirmed_unit_cents:50000}}],
    ['11:12',{type:'simple',row:offering('flat_per_booking',false)}],
    ['13:14',{type:'workflow',row:offering('flat_per_booking',false)}]]);
  let reads=0,queueReads=0;
  const guard=loadModuleWithMocks(admissionPath,{
    '../repositories/resourceBookingPriceConfirmations':{readResourceOfferings:async(_client,s)=>{reads++;return[states.get(`${s.tenantId}:${s.locationId}`).row];}},
    './queueTypeService':{execution:async(_client,s)=>{queueReads++;return{type:states.get(`${s.tenantId}:${s.locationId}`).type,
      capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:true}}}};}},
    './queueSelectionCaptureV4':{readCatalog:async()=>({workflow:{mode:'linear'},services:[service]})}
  });
  await configured(allSource,async()=>{
    for(const s of [scope('6','7'),scope('8','9')]){
      const status=await guard.statuses({},s,{services:[service]});
      assert.equal(status.get('27').confirmed,true);
      assert.deepEqual(guard.catalogOfferings({services:[service]},new Set(['27']),status).blockedServices,[]);
      await assert.rejects(guard.assertLegacyAllowed({},s,['court']),{code:'BOOKING_RESOURCE_SELECTION_REQUIRED'});
    }
    const future=scope('8','10');
    const stale=await guard.statuses({},future,{services:[service]});
    assert.equal(stale.get('27').confirmed,false);
    assert.deepEqual(guard.catalogOfferings({services:[service]},new Set(['27']),stale).blockedServices,
      [{id:'27',name:'Court',reasonCode:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'}]);
    assert.throws(()=>guard.assertSelected(stale,[{serviceId:'27',resources:[{extras:[]}]}]),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
    await assert.rejects(guard.assertLegacyAllowed({},future,['court']),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
    await guard.assertLegacyAllowed({},scope('11','12'),['court']);
    await guard.assertLegacyAllowed({},scope('13','14'),['court']);
    const client={query:async()=>({rows:[{id:'10'}]})};
    await guard.lockScope(client,future);
  });
  const before=[reads,queueReads];
  await configured({...allSource,BOOKING_RESOURCE_PRICE_CONFIRMATION_ENABLED:'0'},async()=>{
    assert.equal(await guard.statuses({},scope('8','10'),{services:[service]}),null);
    await guard.assertLegacyAllowed({},scope('8','10'),['court']);
    await guard.lockScope({query:async()=>{throw Error('Flag-off lock query');}},scope('8','10'));
  });
  assert.deepEqual([reads,queueReads],before);
});

test('future Resource vendor V4 catalog and quote cannot bypass an unconfirmed price',async()=>{
  const raw={workflow:{mode:'linear'},catalogRevision:'a'.repeat(64),services:[service]};
  const price={id:'27',price_amount_cents:45000,location_price_amount_cents:null,currency:'PHP',pricing_basis:'flat_per_booking',service_updated_at:'a',location_updated_at:'a'};
  let captured=0;
  const client={query:async sql=>{
    if(sql.includes('LEFT JOIN resource_booking_price_confirmations'))return{rows:[{...offering('flat_per_booking'),confirmed_unit_cents:50000}]};
    if(sql.includes('AS pricing_basis'))return{rows:[price]};
    if(sql.includes('JOIN service_resource_requirements'))return{rows:[{id:'27',name:'Court',slug:'court'}]};
    throw Error(`Unexpected query: ${sql}`);
  }};
  const v4=loadModuleWithMocks(require.resolve('../src/services/bookingSelectionServiceV4'),{
    './queueSelectionCaptureV4':{readCatalog:async()=>raw,capture:async()=>{captured++;return{};}},
    './queueTypeService':{execution:async()=>({type:'resource',capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:true}}}})},
    './entitlementAdmissionService':{admit:async()=>({})},
    './queueResourceMinimumFeasibility':{evaluate:()=>({requestable:true})}
  });
  await configured(allSource,async()=>{
    const future=scope('88','99');
    const catalog=await v4.catalog(client,future);
    assert.deepEqual(catalog.resourceServiceSlugs,['court']);
    assert.deepEqual(catalog.services,[]);
    assert.equal(catalog.blockedServices[0].reasonCode,'BOOKING_RESOURCE_PRICE_UNCONFIRMED');
    await assert.rejects(v4.quote(client,future,{selectionContractVersion:4,bookingQuantity:1,executionMode:'parallel',
      catalogVersion:v4.pricedVersion(raw.catalogRevision,[price]),serviceSelections:[{serviceSelectionId:'root',serviceId:'27',resources:[{
        resourceSelectionId:'member',resourceMemberId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',quantity:1,durationCount:1,
        durationVersion:durationVersion(),extras:[]}]}]}),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
    assert.equal(captured,0);
  });
});

test('future Resource vendor V1 OTP cannot insert or send for an unconfirmed service',async()=>{
  const events=[];
  const future=scope('88','99');
  const guard=loadModuleWithMocks(admissionPath,{
    '../repositories/resourceBookingPriceConfirmations':{readResourceOfferings:async()=>[{...offering('flat_per_booking'),confirmed_unit_cents:50000}]},
    './queueTypeService':{execution:async()=>({type:'resource',capabilities:{resource:true},policy:{lifecycle:{state:'active'},features:{booking:{enabled:true}}}})},
    './queueSelectionCaptureV4':{readCatalog:async()=>({workflow:{mode:'linear'},services:[service]})}
  });
  const client={query:async sql=>{if(sql.includes('FOR NO KEY UPDATE')){events.push('lock');return{rows:[{id:'99'}]};}throw Error(`Unexpected query: ${sql}`);}};
  const otp=loadModuleWithMocks(require.resolve('../src/services/bookingOtpService'),{
    '../config/env':{jwtSecret:'test-only'},
    '../config/db':{withTransaction:async callback=>callback(client)},
    './platformMaintenanceService':{assertNewIntake:async()=>{}},
    '../repositories/bookingOtps':{createOtp:async()=>{events.push('insert');}},
    './notificationService':{sendEmail:async()=>events.push('delivery'),sendSms:async()=>events.push('delivery')}
  });
  const v4={resolvePublicScope:async()=>future,scopeAllowed:require('../src/services/bookingSelectionServiceV4').scopeAllowed};
  const ids=[[admissionPath,guard],[require.resolve('../src/services/bookingSelectionServiceV4'),v4]];
  const prior=ids.map(([id])=>require.cache[id]);
  try{
    ids.forEach(([id,exports])=>{require.cache[id]={id,filename:id,loaded:true,exports};});
    await configured(allSource,async()=>{
      await assert.rejects(otp.requestBookingOtp({tenant:{_id:'88',slug:'future-vendor',name:'Vendor'},payload:{
        tenantSlug:'future-vendor',locationSlug:'new-location',serviceSlug:'court',scheduledStartAt:'2030-12-01T10:00:00.000Z',
        customerName:'Customer',customerEmail:'customer@example.com'}}),{code:'BOOKING_RESOURCE_PRICE_UNCONFIRMED'});
    });
    assert.deepEqual(events,['lock']);
  }finally{
    ids.forEach(([id],index)=>{if(prior[index])require.cache[id]=prior[index];else delete require.cache[id];});
  }
});

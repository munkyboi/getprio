const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {loadModuleWithMocks} = require('./helpers/loadModuleWithMocks.cjs');

const modulePath = require.resolve('../src/services/resourceBookingPriceConfirmationService');
const baseOffering = {
  tenant_id:'5',location_id:'7',location_service_id:'11',service_id:'13',service_name:'Court rental',
  pricing_basis:'per_selected_resource_duration_unit',effective_unit_cents:45000,currency:'PHP',
  service_active:true,offering_active:true,location_active:true,resource_configured:true
};
function fixture() {
  const state = {offering:{...baseOffering},confirmation:null,catalogRevision:'a'.repeat(64),policyRevision:'1',
    events:[],branchAdvances:0,allowed:true,reads:0};
  const client = {};
  let tail = Promise.resolve();
  const repo = {
    readOffering:async (_client,scope) => {
      state.reads++;
      return String(scope.tenantId)==='5' && scope.locationSlug==='main' && scope.serviceSlug==='court-rental'
        ? {...state.offering} : null;
    },
    readConfirmation:async () => state.confirmation && {...state.confirmation},
    saveConfirmation:async (_client,offering,preview,actor) => {
      state.events.push({offering,preview,actor});
      state.confirmation = {
        pricing_basis:preview.pricingBasis,effective_unit_cents:preview.effectiveUnitCents,
        currency:preview.currency,duration_version:preview.durationVersion,
        preview_revision:preview.expectedRevision,confirmed_by_user_id:String(actor),
        confirmed_at:'2030-01-01T00:00:00.000Z',revision:String(state.events.length)
      };
      return state.confirmation;
    }
  };
  const service = loadModuleWithMocks(modulePath, {
    '../config/db':{pool:client},
    './queueSelectionCaptureV4':{readCatalog:async () => ({
      catalogRevision:state.catalogRevision,workflow:{mode:'linear'},
      services:[{id:'13',durationPolicy:{baseMinutes:60,revision:state.policyRevision}}]
    })},
    '../repositories/resourceLedger':{
      withTenantCatalogTransaction:async (params,callback) => {
        const scheduled=tail.then(async () => {
          if (!await params.authorize(client,{tenantId:String(params.tenantId),actorUserId:String(params.actorUserId)}))
            throw Object.assign(new Error('Denied'),{statusCode:403});
          return callback(client);
        });
        tail=scheduled.catch(()=>{});
        return scheduled;
      },
      advanceBranchRevisions:async (_client,tenantId,locations) => {
        assert.equal(tenantId,'5');assert.deepEqual(locations,['7']);
        state.branchAdvances++;state.catalogRevision=String(state.branchAdvances).padStart(64,'b');
      }
    },
    './vendorQueueTransactionService':{readAuthorizedVendorQueueActor:async (_client,_scope,permission) => {
      assert.equal(permission,'tenant.service.manage');return state.allowed;
    }},
    '../repositories/resourceBookingPriceConfirmations':repo
  });
  const scope={tenantId:'5',locationSlug:'main',serviceSlug:'court-rental'};
  return {state,service,scope};
}

test('preview binds basis, effective location rate, currency and V4 duration version',async()=>{
  const {state,service,scope}=fixture();
  const first=await service.getPreview(scope);
  assert.equal(first.pricingBasis,'per_selected_resource_duration_unit');
  assert.equal(first.effectiveUnitCents,45000);
  assert.equal(first.durationMinutes,60);
  assert.match(first.expectedRevision,/^[a-f0-9]{64}$/u);
  state.offering.effective_unit_cents=50000;
  const override=await service.getPreview(scope);
  assert.equal(override.effectiveUnitCents,50000);
  assert.notEqual(override.expectedRevision,first.expectedRevision);
  state.policyRevision='2';
  assert.notEqual((await service.getPreview(scope)).durationVersion,override.durationVersion);
});

test('confirmation is explicit, audited, and idempotent under concurrent identical posts',async()=>{
  const {state,service,scope}=fixture();
  const preview=await service.getPreview(scope);
  assert.equal(preview.confirmationStatus,'unconfirmed');
  const body={pricingBasis:preview.pricingBasis,expectedRevision:preview.expectedRevision};
  const [first,second]=await Promise.all([
    service.confirm({...scope,actorUserId:'21',body}),
    service.confirm({...scope,actorUserId:'21',body})
  ]);
  assert.equal(first.confirmationStatus,'confirmed');
  assert.equal(second.confirmationStatus,'confirmed');
  assert.equal(state.events.length,1);
  assert.equal(state.branchAdvances,1);
  assert.equal(state.events[0].actor,'21');
  assert.equal((await service.getPreview(scope)).confirmedByUserId,'21');
});

test('saved basis must match choice and stale price, duration or basis cannot be confirmed',async()=>{
  const {state,service,scope}=fixture();
  const preview=await service.getPreview(scope);
  const body={pricingBasis:preview.pricingBasis,expectedRevision:preview.expectedRevision};
  await assert.rejects(service.confirm({...scope,actorUserId:'21',body:{...body,pricingBasis:'flat_per_booking'}}),{code:'RESOURCE_PRICE_BASIS_MISMATCH'});
  state.offering.effective_unit_cents=50000;
  await assert.rejects(service.confirm({...scope,actorUserId:'21',body}),{code:'RESOURCE_PRICE_PREVIEW_STALE'});
  state.offering.effective_unit_cents=45000;
  state.policyRevision='2';
  await assert.rejects(service.confirm({...scope,actorUserId:'21',body}),{code:'RESOURCE_PRICE_PREVIEW_STALE'});
  state.policyRevision='1';
  state.offering.pricing_basis='flat_per_booking';
  await assert.rejects(service.confirm({...scope,actorUserId:'21',body}),{code:'RESOURCE_PRICE_BASIS_MISMATCH'});
  const flat=await service.getPreview(scope);
  assert.equal((await service.confirm({...scope,actorUserId:'21',body:{pricingBasis:'flat_per_booking',expectedRevision:flat.expectedRevision}})).confirmationStatus,'confirmed');
  assert.equal(state.events.length,1);
});

test('base or override rate change makes the existing confirmation stale without rewriting it',async()=>{
  const {state,service,scope}=fixture();
  let preview=await service.getPreview(scope);
  await service.confirm({...scope,actorUserId:'21',body:{pricingBasis:preview.pricingBasis,expectedRevision:preview.expectedRevision}});
  state.offering.effective_unit_cents=60000;
  preview=await service.getPreview(scope);
  assert.equal(preview.confirmationStatus,'stale');
  assert.equal(state.confirmation.effective_unit_cents,45000);
  state.offering.effective_unit_cents=45000;
  state.policyRevision='3';
  assert.equal((await service.getPreview(scope)).confirmationStatus,'stale');
  state.policyRevision='1';
  state.offering.pricing_basis='flat_per_booking';
  assert.equal((await service.getPreview(scope)).confirmationStatus,'stale');
});

test('authorization, tenant scope, unsupported policy and forged body fail without a write',async()=>{
  const {state,service,scope}=fixture();
  const preview=await service.getPreview(scope);
  const body={pricingBasis:preview.pricingBasis,expectedRevision:preview.expectedRevision};
  await assert.rejects(service.getPreview({...scope,tenantId:'6'}),{code:'RESOURCE_PRICE_OFFERING_NOT_FOUND'});
  state.allowed=false;
  await assert.rejects(service.confirm({...scope,actorUserId:'21',body}),{statusCode:403});
  state.allowed=true;
  state.offering.resource_configured=false;
  await assert.rejects(service.confirm({...scope,actorUserId:'21',body}),{code:'RESOURCE_PRICING_POLICY_UNSUPPORTED'});
  await assert.rejects(service.confirm({...scope,actorUserId:'21',body:{...body,confirmedByUserId:'21'}}),{code:'RESOURCE_PRICE_CONFIRMATION_INVALID'});
  assert.equal(state.events.length,0);
  assert.equal(state.branchAdvances,0);
});

test('confirmation migration is ordered after resource pricing basis and has no legacy backfill',()=>{
  const root=path.resolve(__dirname,'../../database/migrations');
  const order=readFileSync(path.join(root,'migration-order.txt'),'utf8').trim().split('\n');
  const index=order.indexOf('20261201_resource_booking_price_confirmations.sql');
  assert.ok(index>order.indexOf('20261129_add_vendor_resource_pricing_basis.sql'));
  const migration=readFileSync(path.join(root,order[index]),'utf8');
  assert.match(migration,/REFERENCES location_services\(id\) ON DELETE CASCADE/u);
  assert.doesNotMatch(migration,/INSERT INTO resource_booking_price_confirmations/u);
});

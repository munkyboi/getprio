const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {loadModuleWithMocks} = require('./helpers/loadModuleWithMocks.cjs');

const endpoint = '/tenant/demo/locations/main/services/court-rental/resource-price-confirmation';
const proposed = {pricingBasis:'per_selected_resource_duration_unit',expectedRevision:'a'.repeat(64)};

async function mountedVendorRouter() {
  const calls = {preview:[],confirmation:[],events:0};
  const denied = (statusCode, message) => Object.assign(new Error(message), {statusCode});
  const router = loadModuleWithMocks(require.resolve('../src/routes/vendorRoutes.js'), {
    '../middleware/auth': {
      authenticate(req,_res,next) {
        const identity = req.get('x-test-identity');
        if (!identity) return next(denied(401,'Authentication required.'));
        req.user={_id:identity,tenantId:identity==='outsider'?'6':'5'};
        return next();
      },
      revalidateAuthenticatedUser:(_req,_res,next)=>next(),
      userHasTenantAccess:(user,tenantId)=>user.tenantId===String(tenantId),
      assertTenantPermission:(user,tenantId,permission)=>{
        if (permission!=='tenant.service.manage' || user._id!=='owner' || user.tenantId!==String(tenantId))
          throw denied(403,'Service management permission required.');
      }
    },
    '../repositories/tenants': {
      findTenantBySlug:async slug=>slug==='demo'?{_id:'5',slug}:slug==='other'?{_id:'6',slug}:null
    },
    '../services/resourceBookingPriceConfirmationService': {
      getPreview:async scope=>{
        calls.preview.push(scope);
        if (scope.locationSlug!=='main' || scope.serviceSlug!=='court-rental') throw denied(404,'Offering not found.');
        return {pricingBasis:proposed.pricingBasis,expectedRevision:proposed.expectedRevision,confirmationStatus:'unconfirmed'};
      },
      confirm:async context=>{
        calls.confirmation.push(context);
        if (context.locationSlug!=='main' || context.serviceSlug!=='court-rental') throw denied(404,'Offering not found.');
        calls.events++;
        return {pricingBasis:context.body.pricingBasis,confirmationStatus:'confirmed'};
      }
    }
  });
  const app=express();
  app.use(express.json());
  app.use('/vendor',router);
  app.use((error,_req,res,_next)=>res.status(error.statusCode||500).json({message:error.message}));
  const server=await new Promise(resolve=>{
    const listening=app.listen(0,'127.0.0.1',()=>resolve(listening));
  });
  return {calls,server,baseUrl:`http://127.0.0.1:${server.address().port}/vendor`};
}

test('mounted Vendor price confirmation route enforces authentication, tenant access and service permission',async()=>{
  const {calls,server,baseUrl}=await mountedVendorRouter();
  const request=(method,identity,path=endpoint)=>fetch(baseUrl+path,{
    method,headers:{'content-type':'application/json',...(identity?{'x-test-identity':identity}:{})},
    ...(method==='POST'?{body:JSON.stringify(proposed)}:{})
  });
  try {
    for (const method of ['GET','POST']) {
      assert.equal((await request(method,null)).status,401);
      assert.equal((await request(method,'outsider')).status,403);
      assert.equal((await request(method,'viewer')).status,403);
      assert.equal((await request(method,'owner','/tenant/other/locations/main/services/court-rental/resource-price-confirmation')).status,403);
    }
    assert.equal(calls.preview.length,0);
    assert.equal(calls.confirmation.length,0);
    assert.equal(calls.events,0);
  } finally {await new Promise(resolve=>server.close(resolve));}
});

test('mounted Vendor GET and POST pass exact path scope and actor, set no-store, and reject wrong offering paths',async()=>{
  const {calls,server,baseUrl}=await mountedVendorRouter();
  const request=(method,path=endpoint)=>fetch(baseUrl+path,{
    method,headers:{'content-type':'application/json','x-test-identity':'owner'},
    ...(method==='POST'?{body:JSON.stringify(proposed)}:{})
  });
  try {
    const preview=await request('GET');
    assert.equal(preview.status,200);
    assert.equal(preview.headers.get('cache-control'),'no-store');
    assert.equal((await preview.json()).confirmationStatus,'unconfirmed');
    assert.deepEqual(calls.preview,[{tenantId:'5',locationSlug:'main',serviceSlug:'court-rental'}]);

    const confirmed=await request('POST');
    assert.equal(confirmed.status,200);
    assert.equal(confirmed.headers.get('cache-control'),'no-store');
    assert.equal((await confirmed.json()).confirmationStatus,'confirmed');
    assert.deepEqual(calls.confirmation,[{
      tenantId:'5',locationSlug:'main',serviceSlug:'court-rental',actorUserId:'owner',body:proposed
    }]);
    assert.equal(calls.events,1);

    for (const method of ['GET','POST']) {
      assert.equal((await request(method,'/tenant/demo/locations/other/services/court-rental/resource-price-confirmation')).status,404);
      assert.equal((await request(method,'/tenant/demo/locations/main/services/other/resource-price-confirmation')).status,404);
    }
    assert.equal(calls.events,1);
  } finally {await new Promise(resolve=>server.close(resolve));}
});

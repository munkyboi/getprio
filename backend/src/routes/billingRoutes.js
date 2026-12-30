const express = require("express");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const tenantRepository = require("../repositories/tenants");
const asyncHandler = require("../middleware/asyncHandler");
const {
  authenticate,
  userHasTenantAccess,
  assertTenantPermission
} = require("../middleware/auth");
const billingRepository = require("../repositories/billing");
const billingService = require("../services/billingService");
const usageCreditService = require("../services/usageCreditService");
const usageCreditRepository = require("../repositories/usageCredits");
const subscriptionLifecycleService = require("../services/subscriptionLifecycleService");
const subscriptionLifecycleRepository = require("../repositories/subscriptionLifecycle");
const privilegedTransactionService = require("../services/privilegedTransactionService");
const privilegedPreviewService = require("../services/privilegedPreviewService");
const db = require("../config/db");
const securityAuditService = require("../services/securityAuditService");
const { requireIdempotency } = require("../middleware/idempotency");
const releaseControls = require("../config/releaseControls");
const { assertReleaseControl, requireReleaseControl } = require("../middleware/releaseControl");

const router = express.Router();
const billingHttpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip || req.socket?.remoteAddress || "unknown"),
  message: { message: "Too many billing requests. Please try again later." }
});
router.use(billingHttpLimiter);

async function getAuthorizedTenant(user, tenantSlug) {
  const tenant = await tenantRepository.findTenantBySlug(String(tenantSlug).toLowerCase());
  if (!tenant) {
    const error = new Error("Tenant not found.");
    error.statusCode = 404;
    throw error;
  }

  if (!userHasTenantAccess(user, tenant._id)) {
    const error = new Error("You do not have access to that tenant.");
    error.statusCode = 403;
    throw error;
  }

  return tenant;
}

function authorizeTenant(permission) {
  return asyncHandler(async (req, _res, next) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    assertTenantPermission(req.user, tenant._id, permission);
    req.authorizedTenant = tenant;
    next();
  });
}

router.get(
  "/plans",
  asyncHandler(async (_req, res) => {
    res.json(await billingService.getBillingOverview(null));
  })
);

router.get("/credit-packs", authenticate, requireReleaseControl("usageCreditCatalog"), asyncHandler(async (_req, res) => res.json({ packs: await usageCreditService.listCatalog() })));
router.get("/capabilities", authenticate, (_req, res) => {
  res.json({ vendorCapacityExperience: releaseControls.vendorCapacityExperience, subscriptionLifecycle: releaseControls.subscriptionLifecycle });
});

function normalizeSubscriptionCheckoutPayload(payload = {}) {
  const billingMode = payload.billingMode === undefined ? "manual" : payload.billingMode;
  const paymentMethod = payload.paymentMethod === undefined
    ? (billingMode === "manual" ? "qrph" : "card")
    : payload.paymentMethod;
  return { ...payload, billingMode, paymentMethod };
}

router.post("/tenant/:tenantSlug/commercial-actions/preview", authenticate, asyncHandler(async (req,res)=>{
  const action=String(req.body.action || "");
  const permissionByAction={"credit.checkout":"tenant.credits.purchase","credit.refund.request":"tenant.credits.refund_request","subscription.checkout":"tenant.billing.manage"};
  if(!permissionByAction[action]) throw Object.assign(new Error("Commercial action is not allowlisted."),{statusCode:400});
  const controlByAction={"credit.checkout":"usageCreditCheckout","credit.refund.request":"usageCreditRefunds"};
  if(controlByAction[action]) assertReleaseControl(controlByAction[action]);
  const tenant=await getAuthorizedTenant(req.user,req.params.tenantSlug);
  assertTenantPermission(req.user,tenant._id,permissionByAction[action]);
  const payload = action === "subscription.checkout"
    ? normalizeSubscriptionCheckoutPayload(req.body.payload || {})
    : (req.body.payload || {});
  const preview=await privilegedPreviewService.resolvePreview({action,target:String(tenant._id),payload});
  const confirmation=await privilegedTransactionService.issueConfirmation({actorId:req.user._id,session:req.auth.session,action,target:String(tenant._id),reason:req.body.reason,payload:preview.payload,previewRevision:preview.revision});
  res.json({preview,confirmation});
}));

async function consumeCommercialConfirmation(req,tenant,action,payload){
  return db.withTransaction(async(client)=>{
    const preview=await privilegedPreviewService.resolvePreview({action,target:String(tenant._id),payload},{client,lock:true});
    return privilegedTransactionService.consumeConfirmation({token:req.get("x-transaction-confirmation"),actorId:req.user._id,session:req.auth.session,action,target:String(tenant._id),reason:req.body.reason,payload,previewRevision:req.body.previewRevision,currentPreviewRevision:preview.revision},{client});
  });
}

router.get(
  "/tenant/:tenantSlug/usage",
  authenticate,
  authorizeTenant("tenant.billing.read"),
  asyncHandler(async (req, res) => {
    const tenant = req.authorizedTenant;
    res.json({
      tenant: { id: String(tenant._id), slug: tenant.slug },
      usage: await usageCreditService.getTenantUsage(tenant._id)
    });
  })
);

router.get(
  "/tenant/:tenantSlug/capacity",
  authenticate,
  requireReleaseControl("vendorCapacityExperience"),
  asyncHandler(async (req, res) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    const commercial = (() => {
      try { assertTenantPermission(req.user, tenant._id, "tenant.capacity.read_commercial"); return true; }
      catch { assertTenantPermission(req.user, tenant._id, "tenant.capacity.read_operational"); return false; }
    })();
    res.json({ capacity: await usageCreditService.getTenantCapacity(tenant._id, commercial), commercial });
  })
);

router.get(
  "/tenant/:tenantSlug/credit-purchases",
  authenticate,
  requireReleaseControl("usageCreditCheckout"),
  asyncHandler(async (req, res) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    assertTenantPermission(req.user, tenant._id, "tenant.capacity.read_commercial");
    res.json({ purchases: await usageCreditRepository.listPurchases(tenant._id) });
  })
);

router.post(
  "/tenant/:tenantSlug/credit-checkout",
  authenticate,
  requireReleaseControl("usageCreditCheckout"),
  authorizeTenant("tenant.credits.purchase"),
  requireIdempotency("tenant.credit_checkout.create"),
  asyncHandler(async (req, res) => {
    const tenant = req.authorizedTenant;
    const payload={packCode:req.body.packCode}; await consumeCommercialConfirmation(req,tenant,"credit.checkout",payload);
    const result=await usageCreditService.createCheckout({ tenant, user: req.user, packCode: req.body.packCode, purchaseKey: req.get("idempotency-key"), requestOrigin: req.get("origin") });
    await securityAuditService.record({actorId:req.user._id,actorRole:"vendor",sessionId:req.auth.sessionId,tenantId:tenant._id,action:"credit.checkout",resourceType:"tenant",resourceId:tenant._id,reason:req.body.reason,outcome:"pending",afterState:{purchaseId:result.purchaseId}});
    res.status(201).json(result);
  })
);

router.post(
  "/tenant/:tenantSlug/credit-purchases/:purchaseId/sync",
  authenticate,
  requireReleaseControl("usageCreditCheckout"),
  asyncHandler(async (req, res) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    assertTenantPermission(req.user, tenant._id, "tenant.credits.purchase");
    res.json(await usageCreditService.syncCheckout(req.params.purchaseId, tenant._id));
  })
);

router.post(
  "/tenant/:tenantSlug/credit-purchases/:purchaseId/refund",
  authenticate,
  requireReleaseControl("usageCreditRefunds"),
  authorizeTenant("tenant.credits.refund_request"),
  requireIdempotency("tenant.credit_refund.request"),
  asyncHandler(async (req, res) => {
    const tenant = req.authorizedTenant;
    const payload={purchaseId:req.params.purchaseId}; await consumeCommercialConfirmation(req,tenant,"credit.refund.request",payload);
    const purchase=await usageCreditService.requestRefund(req.params.purchaseId, tenant._id, req.user._id, req.body.reason);
    await securityAuditService.record({actorId:req.user._id,actorRole:"vendor",sessionId:req.auth.sessionId,tenantId:tenant._id,action:"credit.refund.request",resourceType:"usage_credit_purchase",resourceId:req.params.purchaseId,reason:req.body.reason,outcome:"pending",afterState:{status:purchase.status}});
    res.status(202).json({ purchase });
  })
);

router.get(
  "/tenant/:tenantSlug/subscription",
  authenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    assertTenantPermission(req.user, tenant._id, "tenant.billing.read");
    res.json(await billingService.getBillingOverview(tenant._id));
  })
);

router.get("/tenant/:tenantSlug/transactions", authenticate, authorizeTenant("tenant.billing.read"),
  asyncHandler(async (req, res) => {
    const { page: rawPage = "1", status = "all" } = req.query;
    const page = Number(rawPage);
    if (typeof rawPage !== "string" || !/^[1-9][0-9]{0,5}$/.test(rawPage) || !["all", "paid", "unpaid"].includes(status)) {
      throw Object.assign(new Error("Choose a valid billing history page and status."), { statusCode: 400 });
    }
    res.set("Cache-Control", "no-store").json(await billingRepository.listSubscriptionTransactions(req.authorizedTenant._id, { page, status }));
  })
);

router.get("/tenant/:tenantSlug/profile", authenticate, authorizeTenant("tenant.billing.read"),
  asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store").json({ profile: await billingRepository.getBillingProfile(req.authorizedTenant._id) });
  })
);

const billingProfileLimits = { name: 160, email: 254, line1: 160, line2: 160, city: 100, state: 100, postalCode: 20, country: 2 };
function validateBillingProfile(body) {
  const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !Object.hasOwn(billingProfileLimits, key))) {
    throw invalid("Provide valid billing information.");
  }
  const profile = {};
  for (const [field, limit] of Object.entries(billingProfileLimits)) {
    if (!Object.hasOwn(body, field)) continue;
    if (typeof body[field] !== "string" || body[field].length > limit || [...body[field]].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
      throw invalid("One or more billing fields are invalid or too long.");
    }
    const value = body[field].trim();
    if (value) profile[field] = field === "country" ? value.toUpperCase() : value;
  }
  if (profile.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) throw invalid("Enter a valid billing email.");
  if (profile.country && !/^[A-Z]{2}$/.test(profile.country)) throw invalid("Enter a two-letter country code.");
  return profile;
}

router.put("/tenant/:tenantSlug/profile", authenticate, authorizeTenant("tenant.billing.manage"),
  asyncHandler(async (req, res) => {
    const profile = validateBillingProfile(req.body);
    res.set("Cache-Control", "no-store").json({ profile: await billingRepository.saveBillingProfile(req.authorizedTenant._id, profile) });
  })
);

router.get(
  "/tenant/:tenantSlug/subscription-transitions",
  authenticate,
  requireReleaseControl("subscriptionLifecycle"),
  asyncHandler(async (req, res) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    assertTenantPermission(req.user, tenant._id, "tenant.billing.read");
    res.json({ items: await subscriptionLifecycleRepository.listTransitions(tenant._id) });
  })
);

router.post(
  "/tenant/:tenantSlug/subscription-transitions/preview",
  authenticate,
  requireReleaseControl("subscriptionLifecycle"),
  asyncHandler(async (req, res) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    assertTenantPermission(req.user, tenant._id, "tenant.billing.manage");
    const reason = String(req.body.reason || "").trim();
    const payload = { toPlanSlug: req.body.toPlanSlug };
    const preview = await privilegedPreviewService.resolvePreview({ action: "subscription.transition.request", target: tenant._id, payload });
    const confirmation = await privilegedTransactionService.issueConfirmation({ actorId: req.user._id, session: req.auth.session, action: "subscription.transition.request", target: tenant._id, reason, payload, previewRevision: preview.revision });
    res.json({ preview, confirmation });
  })
);

router.post(
  "/tenant/:tenantSlug/subscription-transitions",
  authenticate,
  requireReleaseControl("subscriptionLifecycle"),
  authorizeTenant("tenant.billing.manage"),
  requireIdempotency("tenant.subscription_transition.create", { retryableErrorCodes: ["SUBSCRIPTION_BUSY", "SUBSCRIPTION_ACTOR_BUSY", "SUBSCRIPTION_PLAN_BUSY", "SUBSCRIPTION_TRANSITION_BUSY", "SUBSCRIPTION_MEMBERSHIP_BUSY"] }),
  asyncHandler(async (req, res) => {
    const tenant = req.authorizedTenant;
    const reason = String(req.body.reason || "").trim();
    if (reason.length < 8) throw Object.assign(new Error("Please provide a clear reason for this plan change."), { statusCode: 400 });
    const transition = await db.withTransaction(async(client)=>{
      const transitionInput = { tenantId: tenant._id, toPlanSlug: req.body.toPlanSlug, reason, actorId: req.user._id, vendorRequested: true, metadata: { requestedBy: "vendor" } };
      const transitionContext = await subscriptionLifecycleService.prepareSubscriptionTransition(transitionInput, { client });
      const payload={toPlanSlug:req.body.toPlanSlug};
      const preview=await privilegedPreviewService.resolvePreview({action:"subscription.transition.request",target:tenant._id,payload},{client,lock:true});
      await privilegedTransactionService.consumeConfirmation({ token: req.get("x-transaction-confirmation"), actorId: req.user._id, session: req.auth.session, action: "subscription.transition.request", target: tenant._id, reason, payload, previewRevision: req.body.previewRevision,currentPreviewRevision:preview.revision },{client});
      return subscriptionLifecycleService.requestTransition(transitionInput, { client, transitionContext });
    });
    await securityAuditService.record({actorId:req.user._id,actorRole:"vendor",sessionId:req.auth.sessionId,tenantId:tenant._id,action:"subscription.transition.request",resourceType:"subscription_transition",resourceId:transition.id,reason,outcome:transition.status,afterState:transition});
    res.status(201).json({ transition });
  })
);

router.post(
  "/tenant/:tenantSlug/checkout",
  authenticate,
  authorizeTenant("tenant.billing.manage"),
  requireIdempotency("tenant.subscription_checkout.create"),
  asyncHandler(async (req, res) => {
    const tenant = req.authorizedTenant;
    const { planSlug, billingInterval, billingMode, paymentMethod } = req.body;
    const checkoutPayload = normalizeSubscriptionCheckoutPayload({ planSlug, billingInterval, billingMode, paymentMethod });
    await consumeCommercialConfirmation(req,tenant,"subscription.checkout",checkoutPayload);
    const checkout = await billingService.createPayMongoCheckout({
      tenant,
      user: req.user,
      planSlug,
      billingInterval,
      billingMode,
      paymentMethod,
      requestOrigin: req.get("origin")
    });

    await securityAuditService.record({actorId:req.user._id,actorRole:"vendor",sessionId:req.auth.sessionId,tenantId:tenant._id,action:"subscription.checkout",resourceType:"tenant",resourceId:tenant._id,reason:req.body.reason,outcome:"pending",afterState:{checkoutSessionId:checkout.checkoutSession?.id,planSlug,billingMode,paymentMethod}});
    res.status(201).json(checkout);
  })
);

router.post(
  "/tenant/:tenantSlug/checkout/:checkoutId/sync",
  authenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getAuthorizedTenant(req.user, req.params.tenantSlug);
    assertTenantPermission(req.user, tenant._id, "tenant.billing.manage");
    const result = await billingService.syncPayMongoCheckout({
      tenant,
      checkoutId: req.params.checkoutId
    });

    res.json(result);
  })
);

module.exports = router;

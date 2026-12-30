const entitlementResolver = require("./entitlementResolver");
const { browserAllowedOrigins, surfaceOrigins } = require("./browserSurfaceUrls");
const { activeEntitlements } = require("../domain/activePlanQuotas");
const crypto = require("crypto");
const db = require("../config/db");
const env = require("../config/env");
const billingRepository = require("../repositories/billing");
const {
  findPlanBySlug,
  listAddOns,
  listPlans
} = require("./subscriptionPlans");
const queueJoinPaymentService = require("./queueJoinPaymentService");
const bookingSmsAlertPaymentService = require("./bookingSmsAlertPaymentService");
const usageCreditService = require("./usageCreditService");

const PAYMONGO_PROVIDER = "paymongo";
const manualPaymentMethods = require("../../../shared/manualSubscriptionPayments.json");

function addMonths(date, months) {
  const next = new Date(date);
  next.setMonth(next.getMonth() + months);
  return next;
}

function normalizeOrigin(origin) {
  return String(origin || "").replace(/\/$/, "");
}

function buildBasicAuth(secretKey) {
  return Buffer.from(`${secretKey}:`).toString("base64");
}

function buildAllowedReturnOrigins() { return browserAllowedOrigins(env); }

const allowedReturnOrigins = buildAllowedReturnOrigins();

function resolveReturnOrigin(requestOrigin) {
  const normalizedOrigin = normalizeOrigin(requestOrigin);
  if (normalizedOrigin && allowedReturnOrigins.has(normalizedOrigin)) {
    return normalizedOrigin;
  }

  return surfaceOrigins(env).vendor;
}

function getTenantBillingUrl(path, requestOrigin) {
  return `${resolveReturnOrigin(requestOrigin)}${path}`;
}

function buildCheckoutReturnUrl(checkout, plan, status, requestOrigin, renewalTenantSlug) {
  const params = new URLSearchParams({
    billing: status,
    plan: plan.slug,
    checkout: checkout._id
  });

  if (renewalTenantSlug) {
    params.set("business", renewalTenantSlug);
    params.set("workspace", "administration");
  }
  const path = renewalTenantSlug ? "/dashboard/account" : "/dashboard";
  return getTenantBillingUrl(`${path}?${params.toString()}`, requestOrigin);
}

function formatPlanResponse(plan) {
  return {
    slug: plan.slug,
    name: plan.name,
    price: plan.price,
    bestFor: plan.bestFor,
    checkoutEnabled: plan.checkoutEnabled,
    entitlements: plan.entitlements,
    included: plan.included
  };
}

function normalizeCheckoutBillingOptions({ billingMode, paymentMethod } = {}) {
  const hasExplicitMode = billingMode !== undefined || paymentMethod !== undefined;
  const normalizedMode = String(billingMode || (hasExplicitMode ? "manual" : "legacy")).toLowerCase();
  const normalizedMethod = String(paymentMethod || (normalizedMode === "manual" ? "qrph" : "")).toLowerCase();

  if (!["manual", "automatic", "legacy"].includes(normalizedMode)) {
    throw Object.assign(new Error("Unknown subscription payment mode."), { statusCode: 400, code: "BILLING_MODE_INVALID" });
  }

  if (normalizedMode === "manual" && ((paymentMethod != null && typeof paymentMethod !== "string")
      || !Object.hasOwn(manualPaymentMethods, normalizedMethod))) {
    throw Object.assign(new Error("Choose QR Ph, GCash, GrabPay, or Maya for a one-time subscription payment."), { statusCode: 400, code: "PAYMENT_METHOD_INVALID" });
  }

  if (normalizedMode === "automatic") {
    if (!["card", "maya"].includes(normalizedMethod)) {
      throw Object.assign(new Error("Automatic recurring payments support card or Maya."), { statusCode: 400, code: "PAYMENT_METHOD_INVALID" });
    }

    throw Object.assign(
      new Error("Automatic recurring payments are not enabled for this PayMongo account yet."),
      { statusCode: 503, code: "PAYMONGO_SUBSCRIPTIONS_UNAVAILABLE" }
    );
  }

  return {
    billingMode: normalizedMode,
    paymentMethod: normalizedMethod || null,
    paymentMethodTypes: normalizedMode === "manual" ? [normalizedMethod] : env.paymongoPaymentMethodTypes
  };
}

async function buildSubscriptionResponse(subscription) {
  if (!subscription) {
    return null;
  }

  const plan = await findPlanBySlug(subscription.planSlug);

  return {
    id: subscription._id,
    planSlug: subscription.planSlug,
    planName: plan?.name || subscription.planSlug,
    status: subscription.status,
    provider: subscription.provider,
    billingMode: subscription.metadata?.billingMode || "legacy",
    paymentMethod: subscription.metadata?.paymentMethod || null,
    billingInterval: subscription.billingInterval,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    entitlements: activeEntitlements({
      ...(plan?.entitlements || {}),
      ...(subscription.entitlements || {})
    })
  };
}

async function getBillingOverview(tenantId) {
  const plans = await listPlans();
  return {
    plans: plans.map(formatPlanResponse),
    addOns: listAddOns(),
    subscription: tenantId
      ? await buildSubscriptionResponse(await billingRepository.getActiveSubscriptionByTenantId(tenantId))
      : null
  };
}

async function getTenantEntitlements(tenantId, options = {}) {
  const subscription = tenantId
    ? await billingRepository.getActiveSubscriptionByTenantId(tenantId, options)
    : null;

  if (subscription?.status === "active") {
    const plan = await findPlanBySlug(subscription.planSlug, options);
    const policy = await entitlementResolver.resolveTenantPolicy(tenantId, options);
    return activeEntitlements({
      ...(plan?.entitlements || {}),
      ...(subscription.entitlements || {}),
      resourceQueueAccess: policy.features.resourceQueue?.enabled === true,
      workflowQueueAccess: policy.features.workflowQueue?.enabled === true
    });
  }

  return {};
}

async function getTenantPlanSummary(tenantId) {
  const subscription = tenantId
    ? await billingRepository.getActiveSubscriptionByTenantId(tenantId)
    : null;
  const plan = subscription?.planSlug ? await findPlanBySlug(subscription.planSlug) : null;

  return {
    planName: subscription?.status === "active" ? (plan?.name || subscription.planSlug || null) : null,
    planSlug: subscription?.status === "active" ? subscription.planSlug : null,
    subscriptionStatus: subscription?.status || null
  };
}

async function assertPaidReviewAccess(tenantId) {
  const plan = await getTenantPlanSummary(tenantId);
  if (plan.subscriptionStatus !== "active" || !plan.planSlug || plan.planSlug === "free") {
    const error = new Error("Review controls require an active paid plan.");
    error.statusCode = 403;
    error.code = "PAID_PLAN_REQUIRED";
    throw error;
  }
}

function toHostedCheckoutBilling(profile) {
  const { name, email, line1, line2, city, state, postalCode, country } = profile;
  const address = Object.fromEntries(Object.entries({ line1, line2, city, state, postal_code: postalCode, country }).filter(([, value]) => value));
  return {
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    ...(Object.keys(address).length ? { address } : {})
  };
}

async function createPayMongoCheckout({
  tenant,
  user,
  planSlug,
  billingInterval = "monthly",
  billingMode,
  paymentMethod,
  requestOrigin
}) {
  const billingOptions = normalizeCheckoutBillingOptions({ billingMode, paymentMethod });
  const currentSubscription = await billingRepository.getActiveSubscriptionByTenantId(tenant._id);
  if (["past_due", "unpaid", "suspended"].includes(currentSubscription?.status)) throw Object.assign(new Error("Please resolve the current subscription balance before starting a new plan checkout."), { statusCode: 409, code: "SUBSCRIPTION_RESTRICTED" });
  const plan = await findPlanBySlug(planSlug);
  if (!plan) {
    const error = new Error("Unknown subscription plan.");
    error.statusCode = 400;
    throw error;
  }
  const isManualCheckout = billingOptions.billingMode === "manual";
  const isActive = currentSubscription?.status === "active";
  const isSameManualPlan = isManualCheckout && plan.slug !== "free" && plan.slug === currentSubscription?.planSlug
    && (isActive || currentSubscription?.status === "expired");
  if (isActive) {
    const currentPlan = await findPlanBySlug(currentSubscription.planSlug);
    if (currentPlan && Number(plan.sortOrder) <= Number(currentPlan.sortOrder) && !isSameManualPlan) throw Object.assign(new Error("Use a scheduled plan transition for a downgrade or paid-plan exit."), { statusCode: 409, code: "SUBSCRIPTION_TRANSITION_REQUIRED" });
  }

  if (!plan.checkoutEnabled) {
    const error = new Error("This plan requires a custom quote.");
    error.statusCode = 400;
    throw error;
  }

  if (!env.paymongoSecretKey) {
    const error = new Error("PayMongo is not configured.");
    error.statusCode = 503;
    throw error;
  }

  if (!["monthly", "annual"].includes(billingInterval)) {
    const error = new Error("Unknown billing interval.");
    error.statusCode = 400;
    throw error;
  }

  if (isSameManualPlan) await billingRepository.assertManualRenewalAvailable(tenant._id, currentSubscription);

  const amountCents =
    billingInterval === "annual"
      ? plan.price.annualAmountCents
      : plan.price.monthlyAmountCents;

  const billing = toHostedCheckoutBilling(await billingRepository.getBillingProfile(tenant._id));
  const checkout = await billingRepository.createCheckoutSession({
    tenantId: tenant._id,
    planSlug: plan.slug,
    provider: PAYMONGO_PROVIDER,
    amountCents,
    currency: plan.price.currency,
    metadata: {
      tenantId: String(tenant._id),
      tenantSlug: tenant.slug,
      planSlug: plan.slug,
      userId: String(user._id),
      billingInterval,
      billingMode: billingOptions.billingMode,
      paymentMethod: billingOptions.paymentMethod,
      expectedSubscriptionId: (isManualCheckout && !isActive ? null : currentSubscription?._id) || null,
      expectedPlanSlug: (isManualCheckout && !isActive ? null : currentSubscription?.planSlug) || null,
      ...(isManualCheckout && isActive ? {
        expectedSubscriptionPeriodEnd: normalizeProviderTimestamp(currentSubscription.currentPeriodEnd)?.toISOString() || null
      } : {})
    }
  });

  const renewalTenantSlug = isSameManualPlan ? tenant.slug : null;
  const successUrl = buildCheckoutReturnUrl(checkout, plan, "success", requestOrigin, renewalTenantSlug);
  const cancelUrl = buildCheckoutReturnUrl(checkout, plan, "cancelled", requestOrigin, renewalTenantSlug);
  const payload = {
    data: {
      attributes: {
        description: `GetPrio ${plan.name} ${billingInterval} subscription for ${tenant.name}`,
        line_items: [
          {
            currency: plan.price.currency,
            amount: amountCents,
            name: `GetPrio ${plan.name}`,
            quantity: 1,
            description: plan.included.join(", ")
          }
        ],
        payment_method_types: billingOptions.paymentMethodTypes,
        metadata: {
          localCheckoutId: checkout._id,
          tenantId: String(tenant._id),
          tenantSlug: tenant.slug,
          planSlug: plan.slug,
          billingInterval,
          billingMode: billingOptions.billingMode,
          paymentMethod: billingOptions.paymentMethod
        },
        send_email_receipt: true,
        show_description: true,
        show_line_items: true,
        ...(Object.keys(billing).length ? { billing } : {}),
        success_url: successUrl,
        cancel_url: cancelUrl
      }
    }
  };

  const response = await fetch(`${env.paymongoApiUrl.replace(/\/$/, "")}/checkout_sessions`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Basic ${buildBasicAuth(env.paymongoSecretKey)}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.errors?.[0]?.detail || data?.errors?.[0]?.code || "Unable to create checkout session.";
    const error = new Error(`PayMongo checkout failed: ${detail}`);
    error.statusCode = 502;
    throw error;
  }

  const attributes = data?.data?.attributes || {};
  const providerCheckoutSessionId = data?.data?.id;
  const checkoutUrl = attributes.checkout_url;

  if (!providerCheckoutSessionId || !checkoutUrl) {
    const error = new Error("PayMongo did not return a checkout URL.");
    error.statusCode = 502;
    throw error;
  }

  const updatedCheckout = await billingRepository.updateCheckoutSessionProviderData(checkout._id, {
    providerCheckoutSessionId,
    checkoutUrl,
    metadata: {
      paymongoResponse: {
        id: providerCheckoutSessionId,
        clientKey: attributes.client_key || null
      }
    }
  });

  return {
    checkoutSession: {
      id: updatedCheckout._id,
      provider: PAYMONGO_PROVIDER,
      providerCheckoutSessionId: updatedCheckout.providerCheckoutSessionId,
      checkoutUrl: updatedCheckout.checkoutUrl,
      status: updatedCheckout.status,
      planSlug: updatedCheckout.planSlug,
      billingInterval,
      billingMode: billingOptions.billingMode,
      paymentMethod: billingOptions.paymentMethod,
      amountCents: updatedCheckout.amountCents,
      currency: updatedCheckout.currency
    }
  };
}

async function retrievePayMongoCheckout(providerCheckoutSessionId) {
  const response = await fetch(
    `${env.paymongoApiUrl.replace(/\/$/, "")}/checkout_sessions/${providerCheckoutSessionId}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${buildBasicAuth(env.paymongoSecretKey)}`
      }
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.errors?.[0]?.detail || data?.errors?.[0]?.code || "Unable to retrieve checkout session.";
    const error = new Error(`PayMongo checkout sync failed: ${detail}`);
    error.statusCode = 502;
    throw error;
  }

  return data?.data || null;
}

function parsePayMongoSignature(signatureHeader) {
  return String(signatureHeader || "")
    .split(",")
    .map((part) => part.trim().split("="))
    .reduce((signature, [key, value]) => {
      if (key) {
        signature[key] = value || "";
      }
      return signature;
    }, {});
}

function safeCompare(left, right) {
  const leftBuffer = Buffer.from(left || "", "hex");
  const rightBuffer = Buffer.from(right || "", "hex");

  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function verifyPayMongoWebhook({ rawBody, signatureHeader, livemode }) {
  if (env.paymongoMode && Boolean(livemode) !== (env.paymongoMode === "live")) {
    return false;
  }
  if (!env.paymongoWebhookSecret) {
    return true;
  }

  const signature = parsePayMongoSignature(signatureHeader);
  const timestamp = signature.t;
  const expectedSignature = livemode ? signature.li : signature.te;

  if (!timestamp || !expectedSignature) {
    return false;
  }

  const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
  const digest = crypto
    .createHmac("sha256", env.paymongoWebhookSecret)
    .update(signedPayload)
    .digest("hex");

  return safeCompare(digest, expectedSignature);
}

function getFirstPayment(checkoutSession) {
  const payments = checkoutSession?.attributes?.payments || [];
  return payments[0]?.data || payments[0] || null;
}

function normalizeProviderTimestamp(value) {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
      return null;
    }

    const milliseconds = numericValue < 100000000000 ? numericValue * 1000 : numericValue;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isPaidPayMongoCheckout(checkoutSession) {
  const attributes = checkoutSession?.attributes || {};
  const payment = getFirstPayment(checkoutSession);
  const paymentAttributes = payment?.attributes || {};
  const paidStatuses = new Set(["paid", "succeeded", "success"]);

  return (
    paidStatuses.has(String(attributes.status || "").toLowerCase()) ||
    paidStatuses.has(String(attributes.payment_status || "").toLowerCase()) ||
    paidStatuses.has(String(paymentAttributes.status || "").toLowerCase()) ||
    Boolean(paymentAttributes.paid_at)
  );
}

async function activateCheckoutSession(checkout, providerCheckoutSessionId, paymentAttributes, providerPaymentId, options = {}) {
  const plan = await findPlanBySlug(checkout.planSlug);
  if (!plan) {
    return {
      missingPlan: true
    };
  }

  await billingRepository.markCheckoutSessionPaid(checkout._id, options);
  const now = new Date();
  const subscription = await billingRepository.activateTenantSubscription(
    {
      tenantId: checkout.tenantId,
      planSlug: plan.slug,
      provider: PAYMONGO_PROVIDER,
      providerCheckoutSessionId,
      billingInterval: checkout.metadata?.billingInterval || "monthly",
      currentPeriodStart: now,
      currentPeriodEnd: addMonths(now, checkout.metadata?.billingInterval === "annual" ? 12 : 1),
      entitlements: plan.entitlements,
      metadata: {
        billingMode: checkout.metadata?.billingMode || "legacy",
        paymentMethod: checkout.metadata?.paymentMethod || null,
        providerPaymentId,
        paidAt: normalizeProviderTimestamp(paymentAttributes.paid_at),
        amount: paymentAttributes.amount || checkout.amountCents,
        currency: paymentAttributes.currency || checkout.currency
      },
      expectedSubscriptionId: checkout.metadata?.expectedSubscriptionId || null,
      expectedPlanSlug: checkout.metadata?.expectedPlanSlug || null,
      expectedSubscriptionPeriodEnd: checkout.metadata?.expectedSubscriptionPeriodEnd,
      manualRenewal: checkout.metadata?.billingMode === "manual" && Object.hasOwn(manualPaymentMethods, checkout.metadata?.paymentMethod)
        && plan.slug !== "free" && checkout.metadata?.expectedPlanSlug === plan.slug
    },
    { ...options, forUpdateNowait: true }
  );

  return {
    subscription: await buildSubscriptionResponse(subscription)
  };
}

async function lockSubscriptionCheckout(checkout, client) {
  // Serialize before event foreign-key checks or checkout/subscription writes.
  const tenant = await client.query("SELECT id FROM tenants WHERE id = $1 FOR UPDATE", [checkout.tenantId]);
  if (!tenant.rows.length) return null;
  const current = await billingRepository.findCheckoutSessionById(checkout._id, { client, forUpdate: true });
  if (!current) return null;
  if (current.tenantId !== checkout.tenantId || current.planSlug !== checkout.planSlug ||
      current.providerCheckoutSessionId !== checkout.providerCheckoutSessionId) {
    throw Object.assign(new Error("Checkout changed while payment was being processed. Reconciliation is required."), {
      statusCode: 409, code: "SUBSCRIPTION_CHECKOUT_CHANGED"
    });
  }
  return current;
}

async function syncPayMongoCheckout({ tenant, checkoutId }) {
  const checkout = await billingRepository.findCheckoutSessionById(checkoutId);
  if (!checkout || checkout.tenantId !== String(tenant._id)) {
    const error = new Error("Checkout session not found.");
    error.statusCode = 404;
    throw error;
  }

  if (checkout.status === "paid") {
    return {
      synced: true,
      paid: true,
      billing: await getBillingOverview(tenant._id)
    };
  }

  if (!checkout.providerCheckoutSessionId) {
    return {
      synced: false,
      paid: false,
      billing: await getBillingOverview(tenant._id)
    };
  }

  const providerCheckout = await retrievePayMongoCheckout(checkout.providerCheckoutSessionId);
  if (!isPaidPayMongoCheckout(providerCheckout)) {
    return {
      synced: true,
      paid: false,
      billing: await getBillingOverview(tenant._id)
    };
  }

  const payment = getFirstPayment(providerCheckout);
  const paymentAttributes = payment?.attributes || {};
  const providerPaymentId = payment?.id || null;

  const activation = await db.withTransaction(async (client) => {
    const current = await lockSubscriptionCheckout(checkout, client);
    if (!current) throw Object.assign(new Error("Checkout session not found."), { statusCode: 404 });
    if (current.status === "paid") {
      return { alreadyPaid: true, subscription: await buildSubscriptionResponse(
        await billingRepository.getActiveSubscriptionByTenantId(current.tenantId, { client })
      ) };
    }
    return activateCheckoutSession(
      current,
      providerCheckout.id || checkout.providerCheckoutSessionId,
      paymentAttributes,
      providerPaymentId,
      { client }
    );
  });

  return {
    synced: true,
    paid: Boolean(activation.subscription) || Boolean(activation.alreadyPaid),
    subscription: activation.subscription || null,
    billing: await getBillingOverview(tenant._id)
  };
}

async function handlePayMongoWebhook(rawBody, signatureHeader) {
  let event;

  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    const error = new Error("Invalid webhook payload.");
    error.statusCode = 400;
    throw error;
  }

  const attributes = event?.data?.attributes || {};
  const livemode = Boolean(attributes.livemode);
  if (!verifyPayMongoWebhook({ rawBody, signatureHeader, livemode })) {
    const error = new Error("Invalid PayMongo webhook signature.");
    error.statusCode = 401;
    throw error;
  }

  const eventType = attributes.type;
  const eventId = event?.data?.id;
  const resource = attributes.data || {};

  if (!eventId || !eventType) {
    const error = new Error("PayMongo webhook is missing event metadata.");
    error.statusCode = 400;
    throw error;
  }

  if (eventType !== "checkout_session.payment.paid") {
    await billingRepository.recordBillingEvent({
      provider: PAYMONGO_PROVIDER,
      providerEventId: eventId,
      eventType,
      payload: event
    });

    return {
      ignored: true,
      eventType
    };
  }

  const providerCheckoutSessionId = resource.id;
  const payment = getFirstPayment(resource);
  const paymentAttributes = payment?.attributes || {};
  const providerPaymentId = payment?.id || null;
  const usageCreditPayment = await usageCreditService.handlePaidCheckout(resource);
  if (usageCreditPayment.handled) {
    await billingRepository.recordBillingEvent({
      provider: PAYMONGO_PROVIDER,
      providerEventId: eventId,
      eventType,
      payload: event
    });
    return { eventType, usageCreditPayment };
  }
  const queueJoinPayment = await queueJoinPaymentService.handlePayMongoPaidCheckout(
    resource,
    event
  );

  if (queueJoinPayment.handled) {
    return {
      eventType,
      queueJoinPayment
    };
  }

  const bookingSmsPayment = await bookingSmsAlertPaymentService.handlePayMongoPaidCheckout(
    resource,
    event
  );

  if (bookingSmsPayment.handled) {
    return {
      eventType,
      bookingSmsPayment
    };
  }

  return db.withTransaction(async (client) => {
    const locatedCheckout = await billingRepository.findCheckoutSessionByProviderId(
      providerCheckoutSessionId,
      { client }
    );
    const checkout = locatedCheckout ? await lockSubscriptionCheckout(locatedCheckout, client) : null;

    const eventRecord = await billingRepository.recordBillingEvent(
      {
        provider: PAYMONGO_PROVIDER,
        providerEventId: eventId,
        eventType,
        providerCheckoutSessionId,
        providerPaymentId,
        tenantId: checkout?.tenantId,
        payload: event
      },
      { client }
    );

    if (!eventRecord) {
      return {
        duplicate: true,
        eventType
      };
    }

    if (!checkout) {
      return {
        missingCheckout: true,
        eventType
      };
    }

    if (checkout.status === "paid") {
      return {
        alreadyPaid: true,
        eventType,
        subscription: await buildSubscriptionResponse(
          await billingRepository.getActiveSubscriptionByTenantId(checkout.tenantId, { client })
        )
      };
    }

    const activation = await activateCheckoutSession(
      checkout,
      providerCheckoutSessionId,
      paymentAttributes,
      providerPaymentId,
      { client }
    );

    if (activation.missingPlan) {
      return {
        missingPlan: true,
        eventType
      };
    }

    return {
      eventType,
      subscription: activation.subscription
    };
  });
}

module.exports = {
  assertPaidReviewAccess,
  getBillingOverview,
  getTenantEntitlements,
  getTenantPlanSummary,
  createPayMongoCheckout,
  syncPayMongoCheckout,
  handlePayMongoWebhook
};

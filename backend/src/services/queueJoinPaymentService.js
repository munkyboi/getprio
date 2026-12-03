const maintenance = require('./platformMaintenanceService');
const db = require("../config/db");
const env = require("../config/env");
const billingRepository = require("../repositories/billing");
const paymentRepository = require("../repositories/queueJoinPayments");
const tenantRepository = require("../repositories/tenants");
const storeLocationRepository = require("../repositories/storeLocations");
const queueDayRepository = require("../repositories/queueDays");
const queueFeeService = require("./queueFeeService");
const queueDayLifecycleService = require("./queueDayLifecycleService");
const pushNotificationService = require("./pushNotificationService");
const allowanceService = require("./allowanceService");
const storeHoursService = require("./storeHoursService");
const { getDateKey } = require("./queueHelpers");
const {
  createTicketForTenantInTransaction,
  assertQueueIntakeOpen,
  assertWaitingIntakeCapacityAvailable,
  recordCreatedTicketEvent,
  maybeNotifyUpcomingTickets,
  publishSnapshot
} = require("./queueService");

const PAYMONGO_PROVIDER = "paymongo";

function buildBasicAuth(secretKey) {
  return Buffer.from(`${secretKey}:`).toString("base64");
}

function getClientUrl(path) {
  return `${env.clientUrl.replace(/\/$/, "")}${path}`;
}

function buildReturnUrl(tenant, payment, status) {
  const locationSlug = payment.payload?.locationSlug;
  const params = new URLSearchParams({
    payment: payment._id,
    payment_status: status,
    tenantSlug: tenant.slug,
    ...(locationSlug ? { locationSlug } : {})
  });

  const path =
    status === "success"
      ? locationSlug
        ? `/ticket/${tenant.slug}/${locationSlug}`
        : `/ticket/${tenant.slug}`
      : locationSlug
        ? `/join/${tenant.slug}/${locationSlug}`
        : `/join/${tenant.slug}`;
  const mobileReturnUrl = payment.payload?.mobileReturnUrl;
  if (mobileReturnUrl) {
    const mobileUrl = new URL(mobileReturnUrl);
    mobileUrl.search = params.toString();
    return mobileUrl.toString();
  }
  return getClientUrl(`${path}?${params.toString()}`);
}

function formatPayment(payment) {
  return {
    id: payment._id,
    tenantId: payment.tenantId,
    tenantName: payment.tenantName,
    tenantSlug: payment.tenantSlug,
    locationSlug: payment.locationSlug || payment.payload?.locationSlug || null,
    otpId: payment.otpId,
    planSlug: payment.planSlug,
    provider: payment.provider,
    providerCheckoutSessionId: payment.providerCheckoutSessionId,
    checkoutUrl: payment.checkoutUrl,
    amountCents: payment.amountCents,
    currency: payment.currency,
    status: payment.status,
    ticketId: payment.ticketId,
    ticketLookupCode: payment.ticketLookupCode,
    queueDayId: payment.queueDayId,
    queueDayVersionAtCheckout: payment.queueDayVersionAtCheckout,
    ticketIssuanceStatus: payment.ticketIssuanceStatus,
    ticketIssuanceReason: payment.ticketIssuanceReason,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt
  };
}

function buildTicketResponse(ticket) {
  return {
    id: String(ticket._id),
    lookupCode: ticket.lookupCode,
    ticketNumber: ticket.ticketNumber,
    customerName: ticket.customerName,
    status: ticket.status
  };
}

function shouldChargeQueueFee(queueFee) {
  return Boolean(queueFee?.enabled) && Number(queueFee?.amountCents || 0) > 0;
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

function getFirstPayment(checkoutSession) {
  const payments = checkoutSession?.attributes?.payments || [];
  return payments[0]?.data || payments[0] || null;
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

async function createPayMongoCheckoutForJoin({ tenant, otpId, payload, queueFee }, admission = {}) {
  await maintenance.assertNewIntake();
  if (!env.paymongoSecretKey) {
    const error = new Error("PayMongo is not configured.");
    error.statusCode = 503;
    throw error;
  }

  const checkoutLocation = payload.locationSlug
    ? await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, payload.locationSlug)
    : await storeLocationRepository.findPrimaryLocationByTenantId(tenant._id);
  if (!checkoutLocation) throw Object.assign(new Error("Queue checkout location not found."), { statusCode: 404 });
  const checkoutQueueDay = checkoutLocation?.queueLifecycleMode === "enforced"
    ? await queueDayLifecycleService.assertIntakeOpen(tenant, checkoutLocation)
    : null;
  const payment = await db.withTransaction(async client => {
    await maintenance.assertNewIntake({ client });
    if (admission.admitOtp) await admission.admitOtp(client);
    const admitted = await paymentRepository.createPayment({
    tenantId: tenant._id,
    otpId,
    planSlug: queueFee.planSlug,
    provider: PAYMONGO_PROVIDER,
    amountCents: queueFee.amountCents,
    currency: queueFee.currency,
    payload: { ...payload, locationId: String(checkoutLocation._id), locationSlug: checkoutLocation.slug },
    queueDayId: checkoutQueueDay?._id,
    queueDayVersionAtCheckout: checkoutQueueDay?.version,
    metadata: {
      purpose: "queue_join_fee",
      locationBindingVersion: 1,
      tenantId: String(tenant._id),
      tenantSlug: tenant.slug,
      planSlug: queueFee.planSlug
    }
    }, { client });
    await allowanceService.reserveAllowance({
      tenantId: tenant._id, resourceKey: 'queueTickets', units: 1,
      reservationKey: `queue-payment:${admitted._id}`, subjectType: 'queue_join_payment',
      subjectId: admitted._id, expiresAt: new Date(Date.now() + 30 * 60 * 1000)
    }, { client });
    return admitted;
  });

  let providerCheckoutSessionId = null;
  let checkoutUrl = null;
  const reservationKey = `queue-payment:${payment._id}`;

  try {
    if (payment.providerCheckoutSessionId && payment.checkoutUrl) {
      return {
        payment,
        checkoutUrl: payment.checkoutUrl,
        providerCheckoutSessionId: payment.providerCheckoutSessionId
      }
    }

    const successUrl = buildReturnUrl(tenant, payment, "success");
    const cancelUrl = buildReturnUrl(tenant, payment, "cancelled");
    const body = {
      data: {
        attributes: {
          description: `GetPrio queue join fee for ${tenant.name}`,
          line_items: [
            {
              currency: queueFee.currency,
              amount: queueFee.amountCents,
              name: "GetPrio queue join fee",
              quantity: 1,
              description: `Priority queue access for ${tenant.name}`
            }
          ],
          payment_method_types: env.paymongoPaymentMethodTypes,
          metadata: {
            purpose: "queue_join_fee",
            localQueueJoinPaymentId: payment._id,
            tenantId: String(tenant._id),
            tenantSlug: tenant.slug,
            planSlug: queueFee.planSlug
          },
          send_email_receipt: true,
          show_description: true,
          show_line_items: true,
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
      body: JSON.stringify(body)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data?.errors?.[0]?.detail || data?.errors?.[0]?.code || "Unable to create checkout session.";
      const error = new Error(`PayMongo checkout failed: ${detail}`);
      error.statusCode = 502;
      throw error;
    }

    const attributes = data?.data?.attributes || {};
    providerCheckoutSessionId = data?.data?.id;
    checkoutUrl = attributes.checkout_url;

    if (!providerCheckoutSessionId || !checkoutUrl) {
      const error = new Error("PayMongo did not return a checkout URL.");
      error.statusCode = 502;
      throw error;
    }

    const updatedPayment = await paymentRepository.updateProviderData(payment._id, {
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
      payment: updatedPayment,
      checkoutUrl,
      providerCheckoutSessionId
    };
  } catch (error) {
    await allowanceService.releaseReservation({ tenantId: tenant._id, resourceKey: "queueTickets", reservationKey }).catch(() => {});
    try {
      await paymentRepository.markFailed(payment._id, {
        providerCheckoutSessionId: providerCheckoutSessionId || payment.providerCheckoutSessionId || null,
        checkoutUrl: checkoutUrl || payment.checkoutUrl || null,
        metadata: {
          failureReason: error.message || "Checkout creation failed.",
          failureStatusCode: error.statusCode || 500
        }
      });
    } catch (markError) {
      console.warn("Unable to mark queue join payment failed", {
        paymentId: payment._id,
        error: markError.message
      });
    }

    throw error;
  }
}

async function createQueueJoinCheckout({ tenant, otpId, payload, queueFee }, admission = {}) {
  const checkout = await createPayMongoCheckoutForJoin({
    tenant,
    otpId,
    payload,
    queueFee
  }, admission);

  return {
    requiresPayment: true,
    queueFee,
    payment: formatPayment(checkout.payment),
    checkoutSession: {
      id: checkout.payment._id,
      provider: PAYMONGO_PROVIDER,
      providerCheckoutSessionId: checkout.providerCheckoutSessionId,
      checkoutUrl: checkout.checkoutUrl,
      status: checkout.payment.status,
      amountCents: checkout.payment.amountCents,
      currency: checkout.payment.currency
    }
  };
}

async function createZeroFeeTicket({ tenant, payload, queueFee }, admission = {}) {
  const location = payload.locationSlug
    ? await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, payload.locationSlug)
    : null;
  if (payload.locationSlug && !location) {
    throw Object.assign(new Error("Location not found. Restart your join at the current branch."), { statusCode: 404 });
  }
  const result = await require("./queueService").createTicket({
    tenant,
    location: location || undefined,
    ...payload
  }, admission);

  return {
    requiresPayment: false,
    queueFee,
    ticket: buildTicketResponse(result.ticket),
    snapshot: result.snapshot
  };
}

async function handleVerifiedJoin({ tenant, otpId, payload }, admission = {}) {
  await maintenance.assertNewIntake();
  await queueFeeService.assertTenantCanAcceptCustomerJoins(tenant._id);
  const queueFee = await queueFeeService.getQueueFeeForTenant(tenant._id);
  if (!shouldChargeQueueFee(queueFee)) {
    return createZeroFeeTicket({ tenant, payload, queueFee }, admission);
  }

  return createQueueJoinCheckout({
    tenant,
    otpId,
    payload,
    queueFee
  }, admission);
}

async function handleDirectJoin({ tenant, payload }) {
  await maintenance.assertNewIntake();
  await queueFeeService.assertTenantCanAcceptCustomerJoins(tenant._id);
  const queueFee = await queueFeeService.getQueueFeeForTenant(tenant._id);
  if (shouldChargeQueueFee(queueFee)) {
    const error = new Error("Verification is required before continuing to payment for this queue.");
    error.statusCode = 409;
    throw error;
  }

  return createZeroFeeTicket({ tenant, payload, queueFee });
}

async function blockBoundPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options) {
  const day = await queueDayRepository.findById(payment.queueDayId, { client: options.client, forUpdate: true });
  await reconcileBoundPaidDay(day, tenant, location, options.client);
  return recordBlockedPaidTicket(payment, tenant, providerPaymentId, paymentAttributes, options, "bound_queue_day_unavailable");
}

async function reconcileBoundPaidDay(day, tenant, location, client) {
  if (day?.state !== "open" || String(day.tenantId) !== String(tenant._id)
    || String(day.locationId) !== String(location?._id)) return { day, transition: null };
  const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
  if (new Date(day.currentClosesAt) > now) return { day, now, transition: null };
  const transition = await queueDayLifecycleService.reconcileDueQueueDayWithClient(client, tenant, location, day, now);
  return { day: transition.queueDay, now, transition };
}

async function recordBlockedPaidTicket(payment, tenant, providerPaymentId, paymentAttributes, options, reason) {
  const blocked = await paymentRepository.markPaidTicketBlocked(payment._id, {
    providerPaymentId, paidAt: normalizeProviderTimestamp(paymentAttributes?.paid_at),
    reason, metadata: { ticketIssuanceBlocked: true, boundQueueDayId: payment.queueDayId, boundLocationId: getStoredPaymentLocationId(payment) }
  }, options);
  await allowanceService.releaseReservation({ tenantId: tenant._id, resourceKey: "queueTickets", reservationKey: `queue-payment:${payment._id}` }, options);
  return { payment: blocked, tenant, ticket: null, alreadyIssued: false, ticketBlocked: true };
}

function boundPaidDayAvailable(day, tenant, location, now = new Date()) {
  return !!(day?.state === "open" && day.intakeMode === "accepting"
    && new Date(day.currentClosesAt) > now && String(day.tenantId) === String(tenant._id)
    && String(day.locationId) === String(location?._id) && tenant.isActive && location?.isActive
    && location.queueLifecycleMode === "enforced");
}

async function boundPaidCustomerAvailable(payment, client) {
  const userId = payment.payload?.userId;
  if (userId == null || userId === "") return true;
  if (typeof userId === "number" && !Number.isSafeInteger(userId)) return false;
  if (!/^[1-9]\d{0,18}$/u.test(String(userId)) || BigInt(userId) > 9223372036854775807n) return false;
  const result = await client.query(`SELECT id FROM users WHERE id=$1
    AND deletion_requested_at IS NULL AND platform_access_suspended_at IS NULL FOR SHARE`, [userId]);
  return result.rows.length > 0;
}

async function issueBoundPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options) {
  if (payment.ticketIssuanceStatus === "refund_pending") {
    return { payment, tenant, ticket: null, alreadyIssued: true, ticketBlocked: true };
  }
  try {
    await queueFeeService.assertTenantCanAcceptCustomerJoins(payment.tenantId, { ...options, forShare: Boolean(options.client) });
  } catch (error) {
    if (error.code !== "SUBSCRIPTION_REQUIRED") throw error;
    return blockBoundPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options);
  }
  const lockedDay = await queueDayRepository.findById(payment.queueDayId, { client: options.client, forUpdate: true });
  const { day, now } = await reconcileBoundPaidDay(lockedDay, tenant, location, options.client);
  if (!boundPaidDayAvailable(day, tenant, location, now) || !await boundPaidCustomerAvailable(payment, options.client)) {
    return blockBoundPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options);
  }
  return persistBoundPaidTicketWithRecovery(payment, tenant, location, providerPaymentId, paymentAttributes, options,
    { day, allowRetry: true });
}

async function persistBoundPaidTicketWithRecovery(payment, tenant, location, providerPaymentId, paymentAttributes, options,
  { day, allowRetry }) {
  await options.client.query("SAVEPOINT bound_paid_issuance");
  try {
    await assertWaitingIntakeCapacityAvailable(tenant, location, { client: options.client, queueDateKey: String(day.businessDate).replaceAll("-", ""), issuance: true });
    const issued = await persistScopedPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options);
    await options.client.query("RELEASE SAVEPOINT bound_paid_issuance");
    return issued;
  } catch (error) {
    if (!["QUEUE_DAY_OVERDUE", "QUEUE_DAY_UNOPENED", "QUEUE_INTAKE_PAUSED", "QUEUE_STATE_CHANGED", "QUEUE_INTAKE_THRESHOLD_REACHED"].includes(error.code)) throw error;
    await options.client.query("ROLLBACK TO SAVEPOINT bound_paid_issuance");
    await options.client.query("RELEASE SAVEPOINT bound_paid_issuance");
    if (allowRetry && error.code === "QUEUE_DAY_OVERDUE") {
      const lockedDay = await queueDayRepository.findById(payment.queueDayId, { client: options.client, forUpdate: true });
      const { day: reconciledDay, now, transition } = await reconcileBoundPaidDay(lockedDay, tenant, location, options.client);
      if (transition?.continuous && boundPaidDayAvailable(reconciledDay, tenant, location, now)) {
        return persistBoundPaidTicketWithRecovery(payment, tenant, location, providerPaymentId, paymentAttributes,
          options, { day: reconciledDay, allowRetry: false });
      }
    }
    return blockBoundPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options);
  }
}

async function persistScopedPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options) {
  const ticket = await createTicketForTenantInTransaction(options.client, {
    ...payment.payload, tenant, location, queueDateKey: options.queueDateKey, allowanceReservationKey: `queue-payment:${payment._id}`
  }, { existingWork: true });
  if (payment.queueDayId && String(ticket.currentQueueDayId) !== String(payment.queueDayId)) {
    throw Object.assign(new Error("Paid ticket admission changed."), { code: "QUEUE_STATE_CHANGED", statusCode: 409 });
  }
  await recordCreatedTicketEvent(options.client, ticket, { actorUserId: payment.payload?.userId, actorRole: payment.payload?.userId ? "customer" : null, source: "public" });
  const updated = await paymentRepository.markPaidWithTicket(payment._id, {
    providerPaymentId, paidAt: normalizeProviderTimestamp(paymentAttributes?.paid_at), ticketId: ticket._id,
    ticketLookupCode: ticket.lookupCode, metadata: { paidAmount: paymentAttributes?.amount || payment.amountCents, paidCurrency: paymentAttributes?.currency || payment.currency }
  }, options);
  return { payment: updated, tenant, ticket, alreadyIssued: false };
}

async function issueLocationBoundLegacyPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options) {
  if (payment.ticketIssuanceStatus === "refund_pending") return { payment, tenant, ticket: null, alreadyIssued: true, ticketBlocked: true };
  const block = () => recordBlockedPaidTicket(payment, tenant, providerPaymentId, paymentAttributes, options, "bound_location_unavailable");
  if (!tenant.isActive || !location?.isActive || !["legacy", "shadow"].includes(location.queueLifecycleMode)) return block();
  try {
    await queueFeeService.assertTenantCanAcceptCustomerJoins(payment.tenantId, { ...options, forShare: Boolean(options.client) });
  } catch (error) {
    if (error.code !== "SUBSCRIPTION_REQUIRED") throw error;
    return block();
  }
  if (!await boundPaidCustomerAvailable(payment, options.client)) return block();
  let dateKey;
  try {
    await options.client.query("SELECT location_id FROM store_hours WHERE location_id=$1 FOR SHARE", [location._id]);
    const admissionTime = new Date();
    dateKey = getDateKey(admissionTime, location.timezone);
    await assertQueueIntakeOpen(tenant, location, { client: options.client, queueDateKey: dateKey });
    if (!(await storeHoursService.getOpenStatus(location, { client: options.client, now: admissionTime })).isOpen) return block();
    await assertWaitingIntakeCapacityAvailable(tenant, location, { client: options.client, queueDateKey: dateKey, issuance: true });
  } catch (error) {
    if (!["QUEUE_DAY_CLOSED", "QUEUE_INTAKE_PAUSED", "QUEUE_INTAKE_THRESHOLD_REACHED"].includes(error.code)) throw error;
    return block();
  }
  return persistScopedPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, { ...options, queueDateKey: dateKey });
}

function getStoredPaymentLocationId(payment) {
  return payment.metadata?.locationBindingVersion === 1 ? payment.payload?.locationId : null;
}

function hasStoredPaymentScope(payment) {
  return Boolean(payment.queueDayId || payment.metadata?.locationBindingVersion != null);
}

async function issueTicketForPaidPayment(payment, providerPaymentId, paymentAttributes, options = {}) {
  const tenant = await tenantRepository.findTenantById(payment.tenantId, options);
  if (!tenant) {
    const error = new Error("Tenant not found for queue join payment.");
    error.statusCode = 404;
    throw error;
  }

  if (payment.ticketId && payment.ticketLookupCode) {
    return {
      payment,
      tenant,
      ticket: null,
      alreadyIssued: true
    };
  }

  const location = options.boundLocation || (payment.payload?.locationSlug
    ? await storeLocationRepository.findLocationByTenantAndSlug(
        tenant._id,
        payment.payload.locationSlug,
        options
      )
    : await storeLocationRepository.findPrimaryLocationByTenantId(tenant._id, options));

  if (payment.queueDayId) {
    return issueBoundPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options);
  }
  if (getStoredPaymentLocationId(payment)) return issueLocationBoundLegacyPaidTicket(payment, tenant, location, providerPaymentId, paymentAttributes, options);
  await queueFeeService.assertTenantCanAcceptCustomerJoins(payment.tenantId, { ...options, forShare: Boolean(options.client) });

  const ticket = await createTicketForTenantInTransaction(options.client, {
    tenant,
    location: location || undefined,
    ...payment.payload,
    allowanceReservationKey: `queue-payment:${payment._id}`
  }, { existingWork: true });

  const updatedPayment = await paymentRepository.markPaidWithTicket(
    payment._id,
    {
      providerPaymentId,
      paidAt: normalizeProviderTimestamp(paymentAttributes?.paid_at),
      ticketId: ticket._id,
      ticketLookupCode: ticket.lookupCode,
      metadata: {
        paidAmount: paymentAttributes?.amount || payment.amountCents,
        paidCurrency: paymentAttributes?.currency || payment.currency
      }
    },
    options
  );

  return {
    payment: updatedPayment,
    tenant,
    ticket,
    alreadyIssued: false
  };
}

async function lockPaidPayment(observed, client) {
  const current = await paymentRepository.findPaymentByIdForUpdate(observed._id, { client });
  if (!current) throw Object.assign(new Error("Queue join payment not found."), { statusCode: 404 });
  if (String(current.tenantId) !== String(observed.tenantId) || current.queueDayId !== observed.queueDayId
    || current.providerCheckoutSessionId !== observed.providerCheckoutSessionId
    || String(getStoredPaymentLocationId(current) || "") !== String(getStoredPaymentLocationId(observed) || "")
    || current.metadata?.locationBindingVersion !== observed.metadata?.locationBindingVersion) {
    throw Object.assign(new Error("Queue payment scope changed. Refresh and try again."), { statusCode: 409 });
  }
  return current;
}

async function withPaidPaymentTransaction(observed, callback) {
  if (!hasStoredPaymentScope(observed)) {
    return db.withTransaction(async client => callback(await lockPaidPayment(observed, client), { client }));
  }
  const advisoryDay = observed.queueDayId ? await queueDayRepository.findById(observed.queueDayId) : null;
  const advisoryLocationId = advisoryDay?.locationId || getStoredPaymentLocationId(observed);
  if (!/^[1-9]\d{0,18}$/u.test(String(advisoryLocationId)) || BigInt(advisoryLocationId) > 9223372036854775807n
    || (observed.queueDayId && (!advisoryDay || String(advisoryDay.tenantId) !== String(observed.tenantId)))
    || (advisoryDay && getStoredPaymentLocationId(observed) && String(advisoryDay.locationId) !== String(getStoredPaymentLocationId(observed)))) {
    throw Object.assign(new Error("Queue payment binding needs reconciliation."), { statusCode: 409 });
  }
  return db.withTransaction(async client => {
    const scope = [observed.tenantId, advisoryLocationId];
    const branch = await client.query("SELECT id FROM store_locations WHERE tenant_id=$1 AND id=$2 FOR UPDATE", scope);
    if (!branch.rows.length) throw Object.assign(new Error("Queue payment location not found."), { statusCode: 404 });
    const payment = await lockPaidPayment(observed, client);
    const boundLocation = await storeLocationRepository.findLocationById(advisoryLocationId, { client });
    await client.query("SELECT id FROM tenants WHERE id=$1 FOR SHARE", [observed.tenantId]);
    await client.query("INSERT INTO resource_ledger_scopes (tenant_id,location_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", scope);
    const result = await callback(payment, { client, boundLocation });
    if (!result.alreadyIssued) await client.query("UPDATE resource_ledger_scopes SET revision=revision+1 WHERE tenant_id=$1 AND location_id=$2", scope);
    return { ...result, location: boundLocation };
  });
}

async function activatePaidPayment(observed, providerPaymentId, paymentAttributes) {
  const result = await withPaidPaymentTransaction(observed, (payment, options) =>
    issueTicketForPaidPayment(payment, providerPaymentId, paymentAttributes, options));

  if (!result.alreadyIssued && !result.ticketBlocked) {
    pushNotificationService.notifyCustomerQueueUpdate({
      tenant: result.tenant, ticket: result.ticket, action: "joined"
    }).catch((error) => {
      console.warn("[push-customer-queue-joined-skipped]", error.message);
    });
    await maybeNotifyUpcomingTickets(result.tenant, {
      ...(result.location ? { location: result.location } : { locationSlug: result.payment.payload?.locationSlug })
    });
  }

  const snapshot = await publishSnapshot(result.tenant, {
    lookupCode: result.payment.ticketLookupCode || result.ticket?.lookupCode,
    ...(result.location ? { location: result.location } : { locationSlug: result.payment.payload?.locationSlug })
  });

  return {
    payment: { ...result.payment, locationSlug: result.location?.slug || result.payment.payload?.locationSlug },
    ticket: result.ticket,
    snapshot,
    ticketBlocked: Boolean(result.ticketBlocked)
  };
}

async function syncQueueJoinPayment({ tenant, paymentId }) {
  const payment = await paymentRepository.findPaymentById(paymentId);
  if (!payment || payment.tenantId !== String(tenant._id)) {
    const error = new Error("Queue join payment not found.");
    error.statusCode = 404;
    throw error;
  }

  if (payment.status === "paid" && payment.ticketLookupCode) {
    const activated = hasStoredPaymentScope(payment) ? await activatePaidPayment(payment, payment.providerPaymentId, {}) : null;
    const snapshot = activated?.snapshot || await publishSnapshot(tenant, {
      lookupCode: payment.ticketLookupCode,
      locationSlug: payment.payload?.locationSlug
    });
    return {
      synced: true,
      paid: true,
      payment: formatPayment(activated?.payment || payment),
      ticket: snapshot.focusTicket
        ? {
            id: snapshot.focusTicket.id,
            lookupCode: snapshot.focusTicket.lookupCode,
            ticketNumber: snapshot.focusTicket.ticketNumber,
            customerName: snapshot.focusTicket.customerName,
            status: snapshot.focusTicket.status
          }
        : undefined,
      snapshot
    };
  }

  if (!payment.providerCheckoutSessionId) {
    return {
      synced: false,
      paid: false,
      payment: formatPayment(payment)
    };
  }

  const providerCheckout = await retrievePayMongoCheckout(payment.providerCheckoutSessionId);
  if (!isPaidPayMongoCheckout(providerCheckout)) {
    return {
      synced: true,
      paid: false,
      payment: formatPayment(payment)
    };
  }

  const providerPayment = getFirstPayment(providerCheckout);
  const paymentAttributes = providerPayment?.attributes || {};
  const activated = await activatePaidPayment(
    payment,
    providerPayment?.id || null,
    paymentAttributes
  );

  return {
    synced: true,
    paid: true,
    payment: formatPayment(activated.payment),
    ticketBlocked: Boolean(activated.ticketBlocked),
    ticket: activated.snapshot.focusTicket
      ? {
          id: activated.snapshot.focusTicket.id,
          lookupCode: activated.snapshot.focusTicket.lookupCode,
          ticketNumber: activated.snapshot.focusTicket.ticketNumber,
          customerName: activated.snapshot.focusTicket.customerName,
          status: activated.snapshot.focusTicket.status
        }
      : activated.ticket
        ? buildTicketResponse(activated.ticket)
        : undefined,
    snapshot: activated.snapshot
  };
}

async function handlePayMongoPaidCheckout(resource, event, options = {}) {
  const providerCheckoutSessionId = resource.id;
  const existingPayment = await paymentRepository.findPaymentByProviderId(
    providerCheckoutSessionId,
    options
  );

  if (!existingPayment) {
    return {
      handled: false
    };
  }

  const providerPayment = getFirstPayment(resource);
  const paymentAttributes = providerPayment?.attributes || {};
  const providerPaymentId = providerPayment?.id || null;

  const eventRecord = await billingRepository.recordBillingEvent(
    {
      provider: PAYMONGO_PROVIDER,
      providerEventId: event?.data?.id,
      eventType: event?.data?.attributes?.type,
      providerCheckoutSessionId,
      providerPaymentId,
      tenantId: existingPayment.tenantId,
      payload: event
    },
    options
  );

  // A durable receipt must not suppress retry of a bound issuance that rolled back.
  if (!eventRecord && (!hasStoredPaymentScope(existingPayment) || existingPayment.ticketId || existingPayment.ticketIssuanceStatus === "refund_pending")) {
    return {
      handled: true,
      duplicate: true
    };
  }

  const activated = await activatePaidPayment(
    existingPayment,
    providerPaymentId,
    paymentAttributes
  );

  return {
    handled: true,
    payment: formatPayment(activated.payment)
  };
}

async function getMonitorUrlForPayment(payment) {
  if (!payment.ticketLookupCode) {
    return null;
  }

  const tenant = await tenantRepository.findTenantById(payment.tenantId);
  if (!tenant) {
    return null;
  }

  return `${env.appBaseUrl.replace(/\/$/, "")}/ticket/${tenant.slug}${payment.payload?.locationSlug ? `/${payment.payload.locationSlug}` : ""}?ticket=${payment.ticketLookupCode}`;
}

module.exports = {
  formatPayment,
  handleDirectJoin,
  handleVerifiedJoin,
  syncQueueJoinPayment,
  handlePayMongoPaidCheckout,
  getMonitorUrlForPayment
};

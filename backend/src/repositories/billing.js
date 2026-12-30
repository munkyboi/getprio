const manualMethods = require("../../../shared/manualSubscriptionPayments.json");
const db = require("../config/db");
const { monthlyAllowancePeriod } = require("../services/entitlementResolver");
const { findPlanBySlug } = require("../services/subscriptionPlans");

function buildQueryClient(client) {
  return client || db.pool;
}

function mapSubscription(row) {
  if (!row) {
    return null;
  }

  return {
    id: String(row.id),
    _id: String(row.id),
    tenantId: String(row.tenant_id),
    planSlug: row.plan_slug,
    status: row.status,
    provider: row.provider,
    providerCustomerId: row.provider_customer_id,
    providerSubscriptionId: row.provider_subscription_id,
    providerCheckoutSessionId: row.provider_checkout_session_id,
    billingInterval: row.billing_interval,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    entitlements: row.entitlements || {},
    metadata: row.metadata || {},
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function parseSubscriptionTimestamps(data = {}) {
  return {
    currentPeriodStart: data.currentPeriodStart || null,
    currentPeriodEnd: data.currentPeriodEnd || null
  };
}

function mapCheckoutSession(row) {
  if (!row) {
    return null;
  }

  return {
    _id: String(row.id),
    tenantId: String(row.tenant_id),
    planSlug: row.plan_slug,
    provider: row.provider,
    providerCheckoutSessionId: row.provider_checkout_session_id,
    status: row.status,
    amountCents: row.amount_cents,
    currency: row.currency,
    checkoutUrl: row.checkout_url,
    metadata: row.metadata || {},
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function normalizeTimestampMetadata(value) {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
      return null;
    }

    const milliseconds = numericValue < 100000000000 ? numericValue * 1000 : numericValue;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value || {};
  }

  return {
    ...value,
    paidAt: normalizeTimestampMetadata(value.paidAt) || value.paidAt
  };
}

async function getActiveSubscriptionByTenantId(tenantId, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const result = await queryClient.query(
    `
      SELECT *
      FROM tenant_subscriptions
      WHERE tenant_id = $1
      ORDER BY
        CASE status
          WHEN 'active' THEN 0
          WHEN 'past_due' THEN 1
          WHEN 'unpaid' THEN 2
          ELSE 3
        END,
        updated_at DESC
      LIMIT 1
      ${options.forShare ? "FOR SHARE" : ""}
    `,
    [tenantId]
  );

  return mapSubscription(result.rows[0]);
}

async function listSubscriptionTransactions(tenantId, { page, status }, options = {}) {
  const pageSize = 20;
  const { rows } = await buildQueryClient(options.client).query(
    `SELECT id, plan_slug, amount_cents, currency, status, created_at,
            metadata->>'billingInterval' AS billing_interval,
            metadata->>'paymentMethod' AS payment_method
       FROM billing_checkout_sessions
      WHERE tenant_id = $1
        AND ($2 = 'all' OR ($2 = 'paid' AND status = 'paid') OR ($2 = 'unpaid' AND status <> 'paid'))
      ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
    [String(tenantId), status, pageSize + 1, (page - 1) * pageSize]
  );
  const items = rows.slice(0, pageSize).map(row => ({
    id: String(row.id),
    planSlug: row.plan_slug,
    billingInterval: ["monthly", "annual"].includes(row.billing_interval) ? row.billing_interval : null,
    paymentMethod: row.payment_method && Object.hasOwn(manualMethods, row.payment_method) ? row.payment_method : null,
    amountCents: row.amount_cents,
    currency: row.currency,
    status: row.status,
    createdAt: row.created_at
  }));
  return { items, page, hasMore: rows.length > pageSize };
}

async function getBillingProfile(tenantId, options = {}) {
  const { rows } = await buildQueryClient(options.client).query(
    "SELECT details FROM tenant_billing_profiles WHERE tenant_id = $1", [String(tenantId)]
  );
  return rows[0]?.details || {};
}

async function saveBillingProfile(tenantId, profile, options = {}) {
  const { rows } = await buildQueryClient(options.client).query(
    `INSERT INTO tenant_billing_profiles (tenant_id, details)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (tenant_id) DO UPDATE SET details = EXCLUDED.details, updated_at = NOW()
     RETURNING details`,
    [String(tenantId), JSON.stringify(profile)]
  );
  return rows[0].details;
}

async function createCheckoutSession(data, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const result = await queryClient.query(
    `
      INSERT INTO billing_checkout_sessions (
        tenant_id,
        plan_slug,
        provider,
        amount_cents,
        currency,
        metadata
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `,
    [
      Number(data.tenantId),
      data.planSlug,
      data.provider,
      data.amountCents,
      data.currency || "PHP",
      JSON.stringify(normalizeMetadata(data.metadata))
    ]
  );

  return mapCheckoutSession(result.rows[0]);
}

async function updateCheckoutSessionProviderData(checkoutId, data, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const result = await queryClient.query(
    `
      UPDATE billing_checkout_sessions
      SET
        provider_checkout_session_id = $2,
        checkout_url = $3,
        metadata = metadata || $4::jsonb
      WHERE id = $1
      RETURNING *
    `,
    [
      Number(checkoutId),
      data.providerCheckoutSessionId || null,
      data.checkoutUrl || null,
      JSON.stringify(normalizeMetadata(data.metadata))
    ]
  );

  return mapCheckoutSession(result.rows[0]);
}

async function findCheckoutSessionByProviderId(providerCheckoutSessionId, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const result = await queryClient.query(
    `
      SELECT *
      FROM billing_checkout_sessions
      WHERE provider_checkout_session_id = $1
      LIMIT 1
    `,
    [providerCheckoutSessionId]
  );

  return mapCheckoutSession(result.rows[0]);
}

async function findCheckoutSessionById(checkoutId, options = {}) {
  if (options.forUpdate && !options.client) throw new Error("Locked checkout reads require a transaction client.");
  const queryClient = buildQueryClient(options.client);
  const result = await queryClient.query(
    `
      SELECT *
      FROM billing_checkout_sessions
      WHERE id = $1
      LIMIT 1
      ${options.forUpdate ? "FOR UPDATE" : ""}
    `,
    [String(checkoutId)]
  );

  return mapCheckoutSession(result.rows[0]);
}

async function markCheckoutSessionPaid(checkoutId, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const result = await queryClient.query(
    `
      UPDATE billing_checkout_sessions
      SET status = 'paid'
      WHERE id = $1
      RETURNING *
    `,
    [String(checkoutId)]
  );

  return mapCheckoutSession(result.rows[0]);
}

async function recordBillingEvent(data, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const result = await queryClient.query(
    `
      INSERT INTO billing_events (
        provider,
        provider_event_id,
        event_type,
        provider_checkout_session_id,
        provider_payment_id,
        tenant_id,
        payload
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (provider, provider_event_id) DO NOTHING
      RETURNING *
    `,
    [
      data.provider,
      data.providerEventId,
      data.eventType,
      data.providerCheckoutSessionId || null,
      data.providerPaymentId || null,
      data.tenantId ? String(data.tenantId) : null,
      JSON.stringify(data.payload || {})
    ]
  );

  return result.rows[0] || null;
}

async function lockActivationSubscriptions(tenantId, options) {
  if (options.forUpdateNowait && !options.client) throw new Error("Fail-fast activation requires a transaction client.");
  const queryClient = buildQueryClient(options.client);
  try {
    return await queryClient.query(
      `SELECT * FROM tenant_subscriptions WHERE tenant_id = $1 AND status IN ('active','past_due','unpaid','suspended') ORDER BY updated_at DESC FOR UPDATE${options.forUpdateNowait ? " NOWAIT" : ""}`,
      [String(tenantId)]
    );
  } catch (error) {
    if (options.forUpdateNowait && error.code === "55P03") {
      throw Object.assign(new Error("Subscription is being updated. Retry payment synchronization after that change completes."), {
        statusCode: 409, code: "SUBSCRIPTION_BUSY"
      });
    }
    throw error;
  }
}

async function assertManualRenewalAvailable(tenantId, subscription, options = {}) {
  if (subscription.metadata?.billingMode === "automatic" || subscription.providerSubscriptionId) {
    throw Object.assign(new Error("Manage this recurring subscription before paying manually."), {
      statusCode: 409, code: "SUBSCRIPTION_RENEWAL_RECURRING"
    });
  }
  if (!normalizeTimestampMetadata(subscription.currentPeriodEnd)) {
    throw Object.assign(new Error("This subscription needs a paid-through date before it can be renewed."), {
      statusCode: 409, code: "SUBSCRIPTION_RENEWAL_PERIOD_REQUIRED"
    });
  }
  const transition = await buildQueryClient(options.client).query(
    `SELECT 1 FROM subscription_transitions
     WHERE tenant_id = $1 AND from_subscription_id = $2 AND status IN ('scheduled', 'pending_payment')
     LIMIT 1`,
    [String(tenantId), String(subscription._id)]
  );
  if (transition.rows.length) {
    throw Object.assign(new Error("Resolve the scheduled plan change before renewing this subscription."), {
      statusCode: 409, code: "SUBSCRIPTION_TRANSITION_PENDING"
    });
  }
}

function addRenewalMonths(anchor, months) {
  const end = new Date(anchor);
  const anchorDay = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(anchorDay, lastDay));
  return end;
}

async function renewManualSubscription(current, data, options) {
  const previous = mapSubscription(current);
  await assertManualRenewalAvailable(data.tenantId, previous, options);
  const paidThrough = new Date(previous.currentPeriodEnd);
  const confirmedAt = data.currentPeriodStart;
  const keepCurrentPeriod = paidThrough > confirmedAt;
  const extensionStart = keepCurrentPeriod ? paidThrough : confirmedAt;
  const extensionEnd = addRenewalMonths(extensionStart, data.billingInterval === "annual" ? 12 : 1);

  // Renewal preserves the subscription ID used by the current allowance ledger.
  const queryClient = options.client;
  const result = await queryClient.query(
    `UPDATE tenant_subscriptions SET provider = $2, provider_checkout_session_id = $3,
       billing_interval = $4, current_period_start = $5, current_period_end = $6,
       metadata = COALESCE(metadata, '{}'::jsonb) || $7::jsonb, updated_at = NOW()
     WHERE id = $1 AND tenant_id = $8 RETURNING *`,
    [previous._id, data.provider, data.providerCheckoutSessionId, data.billingInterval,
      keepCurrentPeriod ? previous.currentPeriodStart : confirmedAt, extensionEnd,
      JSON.stringify(data.metadata || {}), String(data.tenantId)]
  );
  if (keepCurrentPeriod) {
    const priorWindow = monthlyAllowancePeriod(previous, confirmedAt);
    const nextWindow = monthlyAllowancePeriod({ ...previous, currentPeriodEnd: extensionEnd }, confirmedAt);
    if (priorWindow.start && nextWindow.start?.getTime() === priorWindow.start.getTime() && nextWindow.end > priorWindow.end) {
      await queryClient.query(
        `UPDATE subscription_allowance_periods SET period_end = $3
         WHERE subscription_id = $1 AND date_trunc('milliseconds', period_start) = $2::timestamptz
           AND period_end < $3`,
        [previous._id, priorWindow.start, nextWindow.end]
      );
    }
  }
  await queryClient.query(
    `INSERT INTO subscription_transitions
       (tenant_id, from_subscription_id, from_plan_slug, to_plan_slug, transition_type, status,
        reason, effective_at, completed_at, metadata)
     VALUES ($1,$2,$3,$3,'admin_resolution','effective','Provider-confirmed one-time renewal',NOW(),NOW(),$4::jsonb)`,
    [String(data.tenantId), previous._id, previous.planSlug, JSON.stringify({
      kind: "manual_renewal", toSubscriptionId: previous._id, provider: data.provider,
      providerCheckoutSessionId: data.providerCheckoutSessionId,
      previousPaidThrough: paidThrough.toISOString(), extensionStart: extensionStart.toISOString(),
      paidThrough: extensionEnd.toISOString()
    })]
  );
  return mapSubscription(result.rows[0]);
}

async function activateTenantSubscription(data, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const currentResult = await lockActivationSubscriptions(data.tenantId, options);
  if (currentResult.rows.length > 1) throw Object.assign(new Error("Multiple current subscription records require reconciliation."), { statusCode: 409, code: "SUBSCRIPTION_AMBIGUOUS" });
  const current = currentResult.rows[0] || null;
  if (current && ["past_due", "unpaid", "suspended"].includes(current.status)) throw Object.assign(new Error("Restricted subscriptions require provider recovery before a plan change."), { statusCode: 409, code: "SUBSCRIPTION_RESTRICTED" });
  const expectedSubscriptionId = data.expectedSubscriptionId ? String(data.expectedSubscriptionId) : null;
  const periodChanged = current && data.expectedSubscriptionPeriodEnd !== undefined
    && normalizeTimestampMetadata(current.current_period_end) !== data.expectedSubscriptionPeriodEnd;
  if ((current ? String(current.id) : null) !== expectedSubscriptionId
      || (current && data.expectedPlanSlug && current.plan_slug !== data.expectedPlanSlug) || periodChanged) {
    throw Object.assign(new Error("The subscription changed after checkout began. The paid checkout requires reconciliation before activation."), { statusCode: 409, code: "SUBSCRIPTION_REVISION_CONFLICT" });
  }
  if (data.manualRenewal && current?.plan_slug === data.planSlug) {
    if (!options.client) throw new Error("Manual subscription renewal requires a transaction client.");
    return renewManualSubscription(current, data, options);
  }
  await queryClient.query(
    `
      UPDATE tenant_subscriptions
      SET status = 'expired'
      WHERE tenant_id = $1 AND status IN ('active', 'past_due', 'unpaid')
    `,
    [String(data.tenantId)]
  );

  const result = await queryClient.query(
    `
      INSERT INTO tenant_subscriptions (
        tenant_id,
        plan_slug,
        status,
        provider,
        provider_checkout_session_id,
        billing_interval,
        current_period_start,
        current_period_end,
        entitlements,
        metadata
      )
      VALUES ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `,
    [
      String(data.tenantId),
      data.planSlug,
      data.provider,
      data.providerCheckoutSessionId || null,
      data.billingInterval || "monthly",
      data.currentPeriodStart || new Date(),
      data.currentPeriodEnd || null,
      JSON.stringify(data.entitlements || {}),
      JSON.stringify(data.metadata || {})
    ]
  );

  await queryClient.query(
    `INSERT INTO subscription_transitions
       (tenant_id, from_subscription_id, from_plan_slug, to_plan_slug, transition_type, status, reason, effective_at, completed_at, metadata)
     VALUES ($1,$2,$3,$4,$5,'effective','Provider-confirmed paid upgrade',NOW(),NOW(),$6::jsonb)`,
    [String(data.tenantId), current?.id || null, current?.plan_slug || null, data.planSlug,
      current ? "upgrade" : "admin_resolution", JSON.stringify({ toSubscriptionId: String(result.rows[0].id), provider: data.provider, providerCheckoutSessionId: data.providerCheckoutSessionId || null })]
  );

  return mapSubscription(result.rows[0]);
}

async function listSubscriptions(options = {}) {
  const queryClient = buildQueryClient(options.client);
  const limit = Math.min(Number(options.limit || 100), 250);
  const result = await queryClient.query(
    `
      SELECT
        tenant_subscriptions.*,
        tenants.name AS tenant_name,
        tenants.slug AS tenant_slug
      FROM tenant_subscriptions
      INNER JOIN tenants ON tenants.id = tenant_subscriptions.tenant_id
      ORDER BY updated_at DESC
      LIMIT $1
    `,
    [limit]
  );

  return result.rows.map((row) => ({
    ...mapSubscription(row),
    tenantName: row.tenant_name,
    tenantSlug: row.tenant_slug
  }));
}

async function createTenantSubscription(data, options = {}) {
  if (typeof data.tenantId === "number" && !Number.isSafeInteger(data.tenantId)) {
    throw Object.assign(new Error("Tenant identifier must be an exact integer."), { statusCode: 400, code: "INVALID_TENANT_ID" });
  }
  const queryClient = buildQueryClient(options.client);
  const timestamps = parseSubscriptionTimestamps(data);
  const result = await queryClient.query(
    `
      INSERT INTO tenant_subscriptions (
        tenant_id,
        plan_slug,
        status,
        provider,
        provider_customer_id,
        provider_subscription_id,
        provider_checkout_session_id,
        billing_interval,
        current_period_start,
        current_period_end,
        entitlements,
        entitlement_model_version,
        metadata
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      RETURNING *
    `,
    [
      String(data.tenantId),
      data.planSlug,
      data.status || "unpaid",
      data.provider || "manual",
      data.providerCustomerId || null,
      data.providerSubscriptionId || null,
      data.providerCheckoutSessionId || null,
      data.billingInterval || "monthly",
      timestamps.currentPeriodStart,
      timestamps.currentPeriodEnd,
      JSON.stringify(data.entitlements || {}),
      Number(data.entitlementModelVersion || 1),
      JSON.stringify(data.metadata || {})
    ]
  );

  return mapSubscription(result.rows[0]);
}

async function updateTenantSubscription(subscriptionId, changes, options = {}) {
  const queryClient = buildQueryClient(options.client);
  const nextPlan = changes.planSlug ? await findPlanBySlug(changes.planSlug, { client: queryClient }) : null;
  const nextEntitlements = changes.entitlements || (changes.planSlug ? nextPlan?.entitlements || {} : null);
  const result = await queryClient.query(
    `
      UPDATE tenant_subscriptions
      SET
        tenant_id = COALESCE($2, tenant_id),
        plan_slug = COALESCE($3, plan_slug),
        status = COALESCE($4, status),
        provider = COALESCE($5, provider),
        provider_customer_id = $6,
        provider_subscription_id = $7,
        provider_checkout_session_id = $8,
        billing_interval = COALESCE($9, billing_interval),
        current_period_start = $10,
        current_period_end = $11,
        entitlements = COALESCE($12, entitlements),
        metadata = COALESCE($13, metadata),
        updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `,
    [
      Number(subscriptionId),
      changes.tenantId ? Number(changes.tenantId) : null,
      changes.planSlug || null,
      changes.status || null,
      changes.provider || null,
      changes.providerCustomerId ?? null,
      changes.providerSubscriptionId ?? null,
      changes.providerCheckoutSessionId ?? null,
      changes.billingInterval || null,
      changes.currentPeriodStart ?? null,
      changes.currentPeriodEnd ?? null,
      nextEntitlements ? JSON.stringify(nextEntitlements) : null,
      changes.metadata ? JSON.stringify(changes.metadata) : null
    ]
  );

  return mapSubscription(result.rows[0]);
}

module.exports = {
  getActiveSubscriptionByTenantId,
  listSubscriptionTransactions,
  getBillingProfile,
  saveBillingProfile,
  createCheckoutSession,
  updateCheckoutSessionProviderData,
  findCheckoutSessionByProviderId,
  findCheckoutSessionById,
  markCheckoutSessionPaid,
  recordBillingEvent,
  activateTenantSubscription,
  assertManualRenewalAvailable,
  listSubscriptions,
  createTenantSubscription,
  updateTenantSubscription
};

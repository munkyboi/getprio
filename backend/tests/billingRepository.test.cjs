const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function requireWithMocks(targetPath, mocks) {
  const resolvedTarget = require.resolve(targetPath);
  const originals = new Map();

  try {
    for (const [requestPath, mockExports] of Object.entries(mocks)) {
      const resolvedDependency = require.resolve(requestPath, { paths: [path.dirname(resolvedTarget)] });
      originals.set(resolvedDependency, require.cache[resolvedDependency]);
      require.cache[resolvedDependency] = {
        id: resolvedDependency,
        filename: resolvedDependency,
        loaded: true,
        exports: mockExports
      };
    }

    delete require.cache[resolvedTarget];
    return require(resolvedTarget);
  } finally {
    delete require.cache[resolvedTarget];
    for (const [resolvedDependency, originalEntry] of originals.entries()) {
      if (originalEntry) require.cache[resolvedDependency] = originalEntry;
      else delete require.cache[resolvedDependency];
    }
  }
}

test("billing repository normalizes metadata, maps defaults, and activates subscriptions", async () => {
  const calls = [];
  let billingEventAttempts = 0;
  const billingRepository = requireWithMocks("../src/repositories/billing.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query: String(query), params });

          if (String(query).includes("FROM tenant_subscriptions")) {
            return {
              rows: [
                {
                  id: 5,
                  tenant_id: 1,
                  plan_slug: "economical",
                  status: "active",
                  provider: "paymongo",
                  provider_customer_id: null,
                  provider_subscription_id: null,
                  provider_checkout_session_id: null,
                  billing_interval: "monthly",
                  current_period_start: new Date("2026-07-01T00:00:00.000Z"),
                  current_period_end: new Date("2026-08-01T00:00:00.000Z"),
                  entitlements: { staffSeats: 3 },
                  metadata: null,
                  created_at: new Date("2026-07-01T00:00:00.000Z"),
                  updated_at: new Date("2026-07-01T00:00:00.000Z")
                }
              ]
            };
          }

          if (String(query).includes("INSERT INTO billing_checkout_sessions")) {
            return {
              rows: [
                {
                  id: 9,
                  tenant_id: 1,
                  plan_slug: "economical",
                  provider: "paymongo",
                  provider_checkout_session_id: "provider-9",
                  status: "pending",
                  amount_cents: 1000,
                  currency: "PHP",
                  checkout_url: "https://checkout.example.test",
                  metadata: { paidAt: "2026-07-01T00:00:00.000Z", nested: true },
                  created_at: new Date("2026-07-01T00:00:00.000Z"),
                  updated_at: new Date("2026-07-01T00:00:00.000Z")
                }
              ]
            };
          }

          if (String(query).includes("UPDATE billing_checkout_sessions") && String(query).includes("metadata = metadata ||")) {
            return {
              rows: [
                {
                  id: 9,
                  tenant_id: 1,
                  plan_slug: "economical",
                  provider: "paymongo",
                  provider_checkout_session_id: "provider-9",
                  status: "pending",
                  amount_cents: 1000,
                  currency: "PHP",
                  checkout_url: "https://checkout.updated.test",
                  metadata: { paidAt: "2026-07-01T00:00:00.000Z", checkout: true },
                  created_at: new Date("2026-07-01T00:00:00.000Z"),
                  updated_at: new Date("2026-07-01T00:00:00.000Z")
                }
              ]
            };
          }

          if (String(query).includes("INSERT INTO billing_events")) {
            billingEventAttempts += 1;
            if (billingEventAttempts === 2) {
              return { rows: [] };
            }

            return { rows: [{ id: 12, provider: "paymongo", provider_event_id: "evt-1" }] };
          }

          if (String(query).includes("UPDATE tenant_subscriptions")) {
            return {
              rows: [
                {
                  id: 20,
                  tenant_id: 1,
                  plan_slug: "pro",
                  status: "active",
                  provider: "manual",
                  provider_customer_id: null,
                  provider_subscription_id: null,
                  provider_checkout_session_id: null,
                  billing_interval: "monthly",
                  current_period_start: new Date("2026-07-01T00:00:00.000Z"),
                  current_period_end: null,
                  entitlements: { locations: 3, staffSeats: 10 },
                  metadata: {},
                  created_at: new Date("2026-07-01T00:00:00.000Z"),
                  updated_at: new Date("2026-07-01T00:00:00.000Z")
                }
              ]
            };
          }

          if (String(query).includes("INSERT INTO tenant_subscriptions")) {
            return {
              rows: [
                {
                  id: 20,
                  tenant_id: 1,
                  plan_slug: "economical",
                  status: "active",
                  provider: "paymongo",
                  provider_customer_id: null,
                  provider_subscription_id: "sub-20",
                  provider_checkout_session_id: "provider-9",
                  billing_interval: "annual",
                  current_period_start: new Date("2026-07-01T00:00:00.000Z"),
                  current_period_end: new Date("2027-07-01T00:00:00.000Z"),
                  entitlements: { staffSeats: 5 },
                  metadata: { source: "manual" },
                  created_at: new Date("2026-07-01T00:00:00.000Z"),
                  updated_at: new Date("2026-07-01T00:00:00.000Z")
                }
              ]
            };
          }

          return { rows: [] };
        }
      }
    },
    "../services/subscriptionPlans": {
      findPlanBySlug: async (slug) =>
        slug === "pro"
          ? { slug: "pro", entitlements: { locations: 3, staffSeats: 10 } }
          : { slug, entitlements: { staffSeats: 5 } }
    }
  });

  const subscription = await billingRepository.getActiveSubscriptionByTenantId(1);
  assert.equal(subscription._id, "5");
  assert.deepEqual(subscription.metadata, {});

  const checkout = await billingRepository.createCheckoutSession({
    tenantId: 1,
    planSlug: "economical",
    provider: "paymongo",
    amountCents: 1000,
    metadata: { paidAt: 1751328000, nested: true }
  });
  assert.equal(checkout._id, "9");
  assert.deepEqual(checkout.metadata, { paidAt: "2026-07-01T00:00:00.000Z", nested: true });

  const updated = await billingRepository.updateCheckoutSessionProviderData(9, {
    providerCheckoutSessionId: "provider-9",
    checkoutUrl: "https://checkout.updated.test",
    metadata: { paidAt: "2026-07-01T00:00:00.000Z", checkout: true }
  });
  assert.equal(updated.checkoutUrl, "https://checkout.updated.test");

  const event = await billingRepository.recordBillingEvent({
    provider: "paymongo",
    providerEventId: "evt-1",
    eventType: "checkout_session.paid",
    tenantId: 1,
    payload: { checkoutId: 9 }
  });
  assert.equal(event.id, 12);

  const duplicateEvent = await billingRepository.recordBillingEvent({
    provider: "paymongo",
    providerEventId: "evt-2",
    eventType: "checkout_session.paid",
    tenantId: 1,
    payload: { checkoutId: 9 }
  });
  assert.equal(duplicateEvent, null);

  const activated = await billingRepository.activateTenantSubscription({
    tenantId: 1,
    planSlug: "economical",
    provider: "paymongo",
    providerCheckoutSessionId: "provider-9",
    billingInterval: "annual",
    currentPeriodStart: new Date("2026-07-01T00:00:00.000Z"),
    currentPeriodEnd: new Date("2027-07-01T00:00:00.000Z"),
    entitlements: { staffSeats: 5 },
    metadata: { source: "manual" },
    expectedSubscriptionId: "5",
    expectedPlanSlug: "economical"
  });
  assert.equal(activated._id, "20");

  const updatedSubscription = await billingRepository.updateTenantSubscription(20, {
    planSlug: "pro",
    status: "active"
  });
  assert.equal(updatedSubscription.planSlug, "pro");
  assert.deepEqual(updatedSubscription.entitlements, { locations: 3, staffSeats: 10 });

  assert.equal(calls.length >= 6, true);
});

test("same-plan QR Ph renewal preserves the prepaid period and allowance identity", async () => {
  const cases = [
    { from: "2025-12-31T10:00:00.000Z", through: "2026-01-31T10:00:00.000Z", confirmed: "2026-01-20T10:00:00.000Z",
      expectedFrom: "2025-12-31T10:00:00.000Z", expectedThrough: "2026-02-28T10:00:00.000Z", interval: "monthly" },
    { from: "2025-12-31T10:00:00.000Z", through: "2026-01-31T10:00:00.000Z", confirmed: "2026-02-03T10:00:00.000Z",
      expectedFrom: "2026-02-03T10:00:00.000Z", expectedThrough: "2026-03-03T10:00:00.000Z", interval: "monthly" },
    { from: "2027-02-28T10:00:00.000Z", through: "2028-02-29T10:00:00.000Z", confirmed: "2028-02-29T09:00:00.000Z",
      expectedFrom: "2027-02-28T10:00:00.000Z", expectedThrough: "2029-02-28T10:00:00.000Z", interval: "annual" }
  ];
  for (const fixture of cases) {
    const calls = [];
    const current = {
      id: 14, tenant_id: 5, status: "active", plan_slug: "pro", provider: "paymongo",
      current_period_start: new Date(fixture.from), current_period_end: new Date(fixture.through),
      entitlements: { staffSeats: 8 }, metadata: { billingMode: "manual" }
    };
    const client = { query: async (sql, params) => {
      calls.push(sql);
      if (sql.includes("FROM tenant_subscriptions")) return { rows: [current] };
      if (sql.includes("UPDATE tenant_subscriptions SET provider")) {
        assert.equal(params[0], "14");
        assert.equal(params[7], "5");
        assert.equal(params[3], fixture.interval);
        assert.equal(params[4].toISOString(), fixture.expectedFrom);
        assert.equal(params[5].toISOString(), fixture.expectedThrough);
        return { rows: [{ ...current, current_period_start: params[4], current_period_end: params[5] }] };
      }
      if (sql.includes("INSERT INTO subscription_transitions")) assert.equal(JSON.parse(params[3]).kind, "manual_renewal");
      return { rows: [] };
    } };
    const repository = requireWithMocks("../src/repositories/billing.js", { "../config/db": { pool: client } });
    const updated = await repository.activateTenantSubscription({
      tenantId: "5", expectedSubscriptionId: "14", expectedPlanSlug: "pro",
      expectedSubscriptionPeriodEnd: fixture.through, currentPeriodStart: new Date(fixture.confirmed),
      planSlug: "pro", billingInterval: fixture.interval, provider: "paymongo", providerCheckoutSessionId: "fixture-new",
      manualRenewal: true
    }, { client, forUpdateNowait: true });
    assert.equal(updated.id, "14");
    assert.deepEqual(updated.entitlements, { staffSeats: 8 });
    assert.match(calls[0], /FOR UPDATE NOWAIT/);
    assert.equal(calls.some(sql => sql.includes("INSERT INTO tenant_subscriptions")), false);
  }
});

const billingTestDatabase = process.env.RESOURCE_LEDGER_TEST_DATABASE_URL;
test("billing profile and subscription transaction pages are private to their workspace", { skip: !billingTestDatabase }, async () => {
  const { readFileSync } = require("node:fs");
  const { randomUUID } = require("node:crypto");
  const { Pool } = require("pg");
  const url = new URL(billingTestDatabase);
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(["/getprio_test", "/getprio_ledger_test"].includes(url.pathname));
  const schema = `billing_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: billingTestDatabase, options: `-c search_path=${schema}` });
  const repository = requireWithMocks("../src/repositories/billing.js", { "../config/db": { pool } });
  const migration = readFileSync(path.resolve(__dirname, "../../database/migrations/20261229_vendor_billing_profile.sql"), "utf8");
  const baseline = readFileSync(path.resolve(__dirname, "../../database/init.sql"), "utf8");
  try {
    await pool.query(`CREATE SCHEMA ${schema}; CREATE TABLE tenants(id BIGINT PRIMARY KEY); INSERT INTO tenants VALUES (1), (2)`);
    await pool.query(baseline.match(/CREATE TABLE billing_checkout_sessions \([\s\S]*?\n\);/)[0]);
    await pool.query(migration);
    await pool.query(migration);
    assert.deepEqual(await repository.getBillingProfile("1"), {});
    const profile = { name: "Example Business", email: "billing@example.test" };
    assert.deepEqual(await repository.saveBillingProfile("1", profile), profile);
    assert.deepEqual(await repository.getBillingProfile("1"), profile);
    assert.deepEqual(await repository.getBillingProfile("2"), {});
    await pool.query(`INSERT INTO billing_checkout_sessions (tenant_id, plan_slug, amount_cents, status, metadata, checkout_url, created_at)
      SELECT 1, 'economical', 1000, 'pending', '{"billingInterval":"annual","paymentMethod":"paymaya","clientKey":"private"}', 'private', '2026-12-01'
      FROM generate_series(1,21)`);
    await pool.query(`INSERT INTO billing_checkout_sessions (tenant_id, plan_slug, amount_cents, status)
      VALUES (1, 'pro', 5500, 'paid'), (2, 'pro', 9900, 'paid')`);
    const first = await repository.listSubscriptionTransactions("1", { page: 1, status: "unpaid" });
    assert.equal(first.items.length, 20);
    assert.equal(first.hasMore, true);
    assert.deepEqual(first.items[0], {
      id: "21", planSlug: "economical", billingInterval: "annual", paymentMethod: "paymaya",
      amountCents: 1000, currency: "PHP", status: "pending", createdAt: first.items[0].createdAt
    });
    const second = await repository.listSubscriptionTransactions("1", { page: 2, status: "unpaid" });
    assert.deepEqual(second.items.map(item => item.id), ["1"]);
    const paid = await repository.listSubscriptionTransactions("1", { page: 1, status: "paid" });
    assert.deepEqual(paid.items.map(item => item.amountCents), [5500]);
    assert.equal(paid.items[0].paymentMethod, null);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
});

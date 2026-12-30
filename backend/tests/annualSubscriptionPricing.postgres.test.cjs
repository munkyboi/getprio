const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { Client } = require("pg");

const socket = process.env.ANNUAL_DISCOUNT_TEST_SOCKET;

test("published annual discount charges the updated amount on new checkouts without changing existing amounts", { skip: !socket }, async (t) => {
  assert.ok(socket.startsWith("/"), "Use a disposable local PostgreSQL socket directory");
  const client = new Client({ host: socket, port: 55489, user: "postgres", database: "getprio_annual_discount_test" });
  await client.connect();
  t.after(() => client.end());
  const identity = (await client.query("SELECT current_database() AS db, current_setting('listen_addresses') AS listen")).rows[0];
  assert.deepEqual(identity, { db: "getprio_annual_discount_test", listen: "" });
  await client.query("BEGIN");
  const bootstrapped = await client.query("SELECT * FROM subscription_plans ORDER BY slug");
  assert.ok(bootstrapped.rows.every((row) => row.annual_discount_basis_points === null));
  await client.query(`
    CREATE TEMP TABLE subscription_plans (LIKE public.subscription_plans INCLUDING ALL);
    INSERT INTO subscription_plans SELECT * FROM public.subscription_plans;
    ALTER TABLE subscription_plans DROP COLUMN annual_discount_basis_points;
  `);
  const migration = readFileSync(join(__dirname, "../../database/migrations/20261229_subscription_annual_discount.sql"), "utf8");
  await client.query(migration);
  await client.query(migration);

  const dbPath = require.resolve("../src/config/db");
  const originalDb = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: client } };
  t.after(() => {
    if (originalDb) require.cache[dbPath] = originalDb;
    else delete require.cache[dbPath];
  });
  const env = require("../src/config/env");
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "http://127.0.0.1:9/checkout_sessions");
    const { data: { attributes } } = JSON.parse(options.body);
    providerAmounts.push(attributes.line_items[0].amount);
    return {
      ok: true,
      json: async () => ({
        data: { id: `cs_annual_test_${providerAmounts.length}`, attributes: { checkout_url: "http://127.0.0.1:9/test-checkout" } }
      }),
    };
  });
  const oldKey = env.paymongoSecretKey;
  const oldUrl = env.paymongoApiUrl;
  env.paymongoSecretKey = "sk_test_local_fixture_only";
  env.paymongoApiUrl = "http://127.0.0.1:9";
  t.after(() => { env.paymongoSecretKey = oldKey; env.paymongoApiUrl = oldUrl; });

  const providerAmounts = [];
  const plans = require("../src/repositories/subscriptionPlans");
  const billing = require("../src/services/billingService");
  const billingRepository = require("../src/repositories/billing");
  const tenant = (await client.query("INSERT INTO tenants (slug,name) VALUES ('test-annual-discount','Annual discount fixture') RETURNING id AS _id,slug,name")).rows[0];
  const startCheckout = (billingInterval) => billing.createPayMongoCheckout({
    tenant, user: { _id: "1" }, planSlug: "economical",
    billingInterval, billingMode: "manual", paymentMethod: "qrph"
  }).then(({ checkoutSession }) => checkoutSession);

  const before = await plans.findPlanBySlug("economical");
  const oldCheckout = await startCheckout("annual");
  assert.equal(oldCheckout.amountCents, before.price.annualAmountCents);

  const payload = { discountBasisPoints: 2_000, expectedPolicyRevision: before.policyRevision };
  const draft = await plans.readAnnualDiscountChange("economical", payload, { client, lock: true });
  assert.equal(draft.after.annualAmountCents, 479_040);
  const published = await plans.publishAnnualDiscount("economical", payload, null, { client });
  assert.equal(published.policyRevision, before.policyRevision + 1);
  assert.equal((await plans.findPlanBySlug("economical")).price.annualAmountCents, 479_040);
  assert.equal((await plans.findPlanBySlug("economical", { platformView: true })).price.annualAmountCents, before.price.annualAmountCents);
  assert.equal((await startCheckout("annual")).amountCents, 479_040);
  assert.equal((await startCheckout("monthly")).amountCents, before.price.monthlyAmountCents);
  assert.equal((await billingRepository.findCheckoutSessionById(oldCheckout.id)).amountCents, before.price.annualAmountCents);
  assert.deepEqual(providerAmounts, [498_000, 479_040, 49_900]);

  await assert.rejects(plans.readAnnualDiscountChange("economical", payload, { client }),
    { code: "TRANSACTION_PREVIEW_STALE" });
  const increase = { discountBasisPoints: 1_500, expectedPolicyRevision: published.policyRevision };
  const increased = await plans.publishAnnualDiscount("economical", increase, null, { client });
  const nextPlan = await plans.findPlanBySlug("economical");
  assert.deepEqual([nextPlan.price.annualAmountCents, nextPlan.price.annualDisplay], [508_980, "PHP 5,089.80/yr"]);
  const reset = { discountBasisPoints: null, expectedPolicyRevision: increased.policyRevision };
  const resetPricing = await plans.publishAnnualDiscount("economical", reset, null, { client });
  assert.equal(resetPricing.annualAmountCents, before.price.annualAmountCents);
  await client.query("SAVEPOINT bad_discount");
  await assert.rejects(client.query("UPDATE subscription_plans SET annual_discount_basis_points=1000 WHERE slug='free'"),
    { constraint: "subscription_plans_annual_discount_check" });
  await client.query("ROLLBACK TO SAVEPOINT bad_discount");
  await client.query("ROLLBACK");
});

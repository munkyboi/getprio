const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function load(mocks) {
  const target = require.resolve("../src/services/ratingService.js"); const originals = new Map();
  const dependencies = { "../config/db": { withTransaction: async (callback) => callback({ query: async () => ({ rows: [] }) }) }, "./customerBookingDetailEvents": { CHANNEL: 'test_booking_detail' }, ...mocks };
  for (const [request, exports] of Object.entries(dependencies)) { const resolved = require.resolve(request, { paths: [path.dirname(target)] }); originals.set(resolved, require.cache[resolved]); require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }; }
  try { delete require.cache[target]; return require(target); } finally { delete require.cache[target]; for (const [resolved, original] of originals) { if (original) require.cache[resolved] = original; else delete require.cache[resolved]; } }
}

test("customer can leave one five-star vendor review only after completed service", async () => {
  const created = [];
  const booking = { _id: "4", tenantId: "2", customerUserId: "7", status: "completed", queueTicketId: null };
  const service = load({ "../repositories/bookings": { findBookingById: async () => booking, findBookingByIdForUpdate: async () => booking }, "../repositories/organizerCampaigns": {}, "../repositories/ratings": { findVendorReviewForVisit: async () => null, createVendorReview: async (data) => { created.push(data); return data; } }, "./contentModeration": { assertPublicTextFieldsAllowed: () => {} } });
  const rating = await service.rateVendor({ user: { _id: "7" }, bookingId: "4", body: { stars: 5, comment: "Excellent service" } });
  assert.equal(rating.stars, 5); assert.equal(created[0].tenantId, "2");
});

test("registered customer can rate a served queue ticket exactly once", async () => {
  const created = [];
  const ticket = {
    _id: "14",
    tenantId: "2",
    locationId: "3",
    userId: "7",
    status: "served"
  };
  const service = load({
    "../repositories/bookings": {},
    "../repositories/organizerCampaigns": {},
    "../repositories/tickets": {
      findTicketByLookupCode: async () => ticket,
      findTicketByIdForUpdate: async () => ticket
    },
    "../repositories/ratings": {
      createVendorReview: async (data) => {
        created.push(data);
        return { id: "21", ...data };
      },
      findLinkedBookingsForTicket: async () => [],
      findVendorReviewForVisit: async () => null
    },
    "./contentModeration": { assertPublicTextFieldsAllowed: () => {} }
  });

  const status = await service.getQueueTicketRating({ user: { _id: "7" }, lookupCode: "abcd1234" });
  assert.deepEqual(status, { eligible: true, rating: null });

  const rating = await service.rateQueueTicket({
    user: { _id: "7" },
    lookupCode: "abcd1234",
    body: { stars: 5, comment: "Fast and friendly" }
  });
  assert.equal(rating.ticketId, "14");
  assert.equal(created[0].bookingId, null);
  assert.equal(created[0].tenantId, "2");
  assert.equal(created[0].customerUserId, "7");
});

test("queue ratings reject unregistered ownership and unfinished visits", async () => {
  const loadService = (ticket) => load({
    "../repositories/bookings": {},
    "../repositories/organizerCampaigns": {},
    "../repositories/tickets": { findTicketByLookupCode: async () => ticket },
    "../repositories/ratings": { createVendorReview: async (data) => data },
    "./contentModeration": { assertPublicTextFieldsAllowed: () => {} }
  });

  await assert.rejects(
    () => loadService({ _id: "14", tenantId: "2", userId: null, status: "served" }).rateQueueTicket({
      user: { _id: "7", email: "matching@example.com" },
      lookupCode: "abcd1234",
      body: { stars: 5 }
    }),
    { statusCode: 404 }
  );
  await assert.rejects(
    () => loadService({ _id: "14", tenantId: "2", userId: "7", status: "called" }).rateQueueTicket({
      user: { _id: "7" },
      lookupCode: "abcd1234",
      body: { stars: 5 }
    }),
    { statusCode: 409 }
  );
});

test("queue vendor reviews have a single booking-or-ticket source constraint", () => {
  const migration = fs.readFileSync(
    path.resolve(__dirname, "../../database/migrations/20260809_05_add_queue_ticket_vendor_reviews.sql"),
    "utf8"
  );
  const routes = fs.readFileSync(path.resolve(__dirname, "../src/routes/accountRoutes.js"), "utf8");

  assert.match(migration, /ALTER COLUMN booking_id DROP NOT NULL/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS ticket_id BIGINT REFERENCES tickets\(id\)/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS vendor_reviews_ticket_unique_idx/);
  assert.match(migration, /booking_id IS NOT NULL AND ticket_id IS NULL/);
  assert.match(migration, /booking_id IS NULL AND ticket_id IS NOT NULL/);
  assert.match(routes, /router\.get\("\/tickets\/:lookupCode\/rating"/);
  assert.match(routes, /router\.post\("\/tickets\/:lookupCode\/rating"/);
});

test("customer ratings are retired before reading campaign data", async () => {
  const service = load({ "../repositories/bookings": {}, "../repositories/organizerCampaigns": { findCampaignById: async () => ({ id: "9", organizerUserId: "7", status: "collected" }), findContributionById: async () => ({ id: "5", campaignId: "9", contributorUserId: "8", status: "accepted" }) }, "../repositories/ratings": { createTrustRating: async (data) => data }, "./contentModeration": { assertPublicTextFieldsAllowed: () => {} } });
  await assert.rejects(() => service.rateCampaignUser({ user: { _id: "7" }, campaignId: "9", contributionId: "5", body: { stars: 2 } }), { statusCode: 410 });
});

test("retired customer trust ratings cannot receive new appeals", async () => {
  const created = [];
  const repository = {
    findTrustRatingById: async () => ({ id: "3", rater_user_id: "7", subject_user_id: "8", created_at: new Date().toISOString() }),
    createDispute: async (data) => { created.push(data); return data; }
  };
  const service = load({ "../repositories/bookings": {}, "../repositories/organizerCampaigns": {}, "../repositories/ratings": repository, "./contentModeration": { assertPublicTextFieldsAllowed: () => {} } });
  await assert.rejects(() => service.disputeRating({ user: { _id: "8" }, body: { ratingType: "user_trust", ratingId: "3", reason: "Incorrect" } }), { statusCode: 410 });
  assert.deepEqual(created, []);
});

test("vendor review authors can still appeal while unrelated users cannot", async () => {
  const repository = {
    findVendorReviewById: async () => ({ id: "3", customer_user_id: "8", created_at: new Date().toISOString() }),
    createDispute: async (data) => data
  };
  const service = load({ "../repositories/bookings": {}, "../repositories/ratings": repository, "./contentModeration": { assertPublicTextFieldsAllowed: () => {} } });
  await assert.rejects(() => service.disputeRating({ user: { _id: "9" }, body: { ratingType: "vendor_review", ratingId: "3", reason: "Incorrect" } }), { statusCode: 404 });
  const appeal = await service.disputeRating({ user: { _id: "8" }, body: { ratingType: "vendor_review", ratingId: "3", reason: "Incorrect" } });
  assert.equal(appeal.ratingType, "vendor_review");
  assert.equal(appeal.reporterUserId, "8");
});

test("reviews enforce the 500 character limit on creation and revision", async () => {
  const service = load({
    "../repositories/bookings": {}, "../repositories/organizerCampaigns": {},
    "../repositories/tickets": { findTicketByLookupCode: async () => ({ _id: '1', tenantId: '2', userId: '7', status: 'served' }), findTicketByIdForUpdate: async () => ({ _id: '1', tenantId: '2', userId: '7', status: 'served' }) },
    "../repositories/ratings": { findLinkedBookingsForTicket: async () => [], findVendorReviewForVisit: async () => null, createVendorReview: async data => data, reviseVendorReview: async data => data },
    "./contentModeration": { assertPublicTextFieldsAllowed: () => {} }
  });
  for (const length of [0, 500]) {
    const review = await service.rateQueueTicket({ user: { _id: '7' }, lookupCode: 'TICKET', body: { stars: 4, comment: 'x'.repeat(length) } });
    assert.equal(review.comment.length, length);
  }
  await assert.rejects(() => service.rateQueueTicket({ user: { _id: '7' }, lookupCode: 'TICKET', body: { stars: 4, comment: 'x'.repeat(501) } }), { statusCode: 400 });
  await assert.rejects(() => service.reviseVendorReview({ user: { _id: '7' }, reviewId: '1', body: { stars: 4, comment: 'x'.repeat(501) } }), { statusCode: 400 });
});

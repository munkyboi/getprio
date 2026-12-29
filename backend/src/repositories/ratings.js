const db = require("../config/db");

async function createVendorReview({ bookingId, ticketId, tenantId, customerUserId, stars, comment }, options = {}) {
  const { rows } = await (options.client || db.pool).query(
    `INSERT INTO vendor_reviews (booking_id, ticket_id, tenant_id, customer_user_id, stars, comment)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [
      bookingId ? Number(bookingId) : null,
      ticketId ? Number(ticketId) : null,
      Number(tenantId),
      Number(customerUserId),
      stars,
      comment || null
    ]
  );
  return rows[0];
}

async function findLinkedBookingsForTicket(ticketId, options = {}) {
  const { rows } = await (options.client || db.pool).query(
    `SELECT id, tenant_id, location_id, customer_user_id, queue_ticket_id
     FROM bookings WHERE queue_ticket_id = $1 ORDER BY id LIMIT 2`,
    [Number(ticketId)]
  );
  return rows;
}

async function findVendorReviewForVisit({ bookingId, ticketId, tenantId, customerUserId }, options = {}) {
  const values = [Number(tenantId), bookingId ? Number(bookingId) : null, ticketId ? Number(ticketId) : null];
  const ownerFilter = customerUserId ? "AND customer_user_id = $4" : "";
  if (customerUserId) values.push(Number(customerUserId));
  const { rows } = await (options.client || db.pool).query(
    `SELECT * FROM vendor_reviews WHERE tenant_id = $1
       AND (booking_id = $2 OR ticket_id = $3) ${ownerFilter}
     ORDER BY created_at, id LIMIT 1`,
    values
  );
  return rows[0] || null;
}

async function findVendorReviewByTicketId(ticketId, customerUserId) {
  const { rows } = await db.pool.query(
    `SELECT * FROM vendor_reviews
     WHERE ticket_id = $1 AND customer_user_id = $2
     LIMIT 1`,
    [Number(ticketId), Number(customerUserId)]
  );
  return rows[0] || null;
}

// Preserve every historical row for moderation and disputes. Public views pick
// the first submitted review only when a booking/ticket link is unambiguous and
// agrees on tenant, branch and account. Rank before visibility/moderation so
// hiding one review cannot reveal a second review for the same visit.
const CANONICAL_REVIEWS_CTE = `WITH review_links AS (
  SELECT reviews.*,
    CASE WHEN link.link_count = 1
      AND linked_booking.tenant_id = reviews.tenant_id
      AND linked_booking.customer_user_id = reviews.customer_user_id
      AND visit_ticket.tenant_id = reviews.tenant_id
      AND visit_ticket.location_id = linked_booking.location_id
      AND visit_ticket.user_id = reviews.customer_user_id
      AND (reviews.booking_id IS NULL OR reviews.booking_id = linked_booking.id)
      THEN visit_ticket.id ELSE NULL END AS visit_ticket_id
  FROM vendor_reviews reviews
  LEFT JOIN bookings source_booking ON source_booking.id = reviews.booking_id
  LEFT JOIN tickets visit_ticket ON visit_ticket.id = COALESCE(source_booking.queue_ticket_id, reviews.ticket_id)
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS link_count, MIN(id) AS booking_id
    FROM bookings WHERE queue_ticket_id = visit_ticket.id
  ) link ON TRUE
  LEFT JOIN bookings linked_booking ON linked_booking.id = link.booking_id
  WHERE reviews.tenant_id = $1
), ranked_reviews AS (
  SELECT review_links.*,
    ROW_NUMBER() OVER (
      PARTITION BY customer_user_id,
        CASE WHEN visit_ticket_id IS NULL THEN 'review:' || id::text ELSE 'ticket:' || visit_ticket_id::text END
      ORDER BY created_at, id
    ) AS visit_rank
  FROM review_links
)`;

async function getVendorAggregate(tenantId) {
  const { rows } = await db.pool.query(`${CANONICAL_REVIEWS_CTE}
    SELECT COALESCE(ROUND(AVG(stars)::numeric, 1), 0)::float AS average, count(*)::int AS count
    FROM ranked_reviews WHERE visit_rank = 1 AND moderation_status = 'active'`, [Number(tenantId)]);
  return rows[0];
}

function maskCustomerName(name) {
  const parts = String(name || "Customer").trim().split(/\s+/);
  if (parts.length < 2) return parts[0] || "Customer";
  const last = [...parts[parts.length - 1]];
  return `${parts[0]} ${last[0]}***${last.length > 1 ? last[last.length - 1] : ""}`;
}
async function listPublicVendorReviews(tenantId, limit = 20, offset = 0) {
  const { rows } = await db.pool.query(
    `${CANONICAL_REVIEWS_CTE}
     SELECT reviews.id, reviews.stars, reviews.comment, reviews.vendor_reply, reviews.created_at,
      COALESCE(NULLIF(users.display_name, ''), users.name) AS customer_display_name
     FROM ranked_reviews reviews JOIN users ON users.id = reviews.customer_user_id
     WHERE reviews.visit_rank = 1 AND reviews.moderation_status = 'active' AND reviews.public_visible = TRUE
     ORDER BY reviews.created_at DESC, reviews.id DESC LIMIT $2 OFFSET $3`, [Number(tenantId), Number(limit), Number(offset)]
  );
  return rows.map(row => ({ ...row, customer_display_name: maskCustomerName(row.customer_display_name) }));
}
async function countPublicVendorReviews(tenantId) {
  const { rows } = await db.pool.query(`${CANONICAL_REVIEWS_CTE}
    SELECT count(*)::int AS count FROM ranked_reviews
    WHERE visit_rank = 1 AND moderation_status = 'active' AND public_visible = TRUE`, [Number(tenantId)]);
  return rows[0].count;
}
async function listVendorReviews(tenantId, limit, offset, { search, stars, visibility, sort } = {}) {
  const values = [Number(tenantId), limit, offset];
  const filters = [];
  if (search) {
    const parameter = values.push(search);
    filters.push(`(STRPOS(LOWER(COALESCE(reviewer_display_name, '')), LOWER($${parameter})) > 0
      OR STRPOS(LOWER(COALESCE(comment, '')), LOWER($${parameter})) > 0)`);
  }
  if (stars !== undefined) filters.push(`stars = $${values.push(stars)}`);
  if (visibility === "public") filters.push("moderation_status = 'active' AND public_visible = TRUE");
  if (visibility === "hidden") filters.push("moderation_status = 'active' AND public_visible = FALSE");
  if (visibility === "moderated") filters.push("moderation_status <> 'active'");
  const filterClause = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const order = sort === "oldest" ? "ASC" : "DESC";

  const { rows } = await db.pool.query(`WITH tenant_reviews AS (
    SELECT reviews.id, reviews.stars, reviews.comment, reviews.created_at, reviews.moderation_status, reviews.public_visible,
      COALESCE(NULLIF(BTRIM(reviewer.display_name), ''), NULLIF(BTRIM(reviewer.name), '')) AS reviewer_display_name
    FROM vendor_reviews reviews
    LEFT JOIN users reviewer ON reviewer.id = reviews.customer_user_id AND reviewer.deletion_requested_at IS NULL
    WHERE reviews.tenant_id = $1
  )
  SELECT id, stars, comment, created_at, moderation_status, public_visible, reviewer_display_name
  FROM tenant_reviews ${filterClause}
  ORDER BY created_at ${order}, id ${order} LIMIT $2 OFFSET $3`, values);
  return rows;
}
async function setReviewVisibility(tenantId, reviewId, visible) {
  const { rows } = await db.pool.query(`UPDATE vendor_reviews SET public_visible = $3 WHERE tenant_id = $1 AND id = $2 RETURNING id, public_visible`, [Number(tenantId), Number(reviewId), visible]);
  return rows[0] || null;
}

async function findVendorReviewById(reviewId) {
  const { rows } = await db.pool.query("SELECT * FROM vendor_reviews WHERE id = $1 LIMIT 1", [Number(reviewId)]);
  return rows[0] || null;
}

async function findTrustRatingById(ratingId) {
  const { rows } = await db.pool.query("SELECT * FROM user_trust_ratings WHERE id = $1 LIMIT 1", [Number(ratingId)]);
  return rows[0] || null;
}

async function listDisputes() {
  const { rows } = await db.pool.query(
    `SELECT disputes.*, users.email AS reporter_email FROM rating_disputes disputes
     JOIN users ON users.id = disputes.reporter_user_id ORDER BY disputes.created_at DESC LIMIT 200`
  );
  return rows;
}

async function resolveDispute({ disputeId, actorUserId, status, moderationStatus }) {
  return db.withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE rating_disputes SET dispute_status = $2, resolved_by_user_id = $3, resolved_at = NOW()
       WHERE id = $1 AND dispute_status IN ('open','reviewing') RETURNING *`,
      [Number(disputeId), status, Number(actorUserId)]
    );
    const dispute = result.rows[0];
    if (!dispute) return null;
    const table = dispute.rating_type === "vendor_review" ? "vendor_reviews" : "user_trust_ratings";
    await client.query(`UPDATE ${table} SET moderation_status = $2 WHERE id = $1`, [Number(dispute.rating_id), moderationStatus]);
    return dispute;
  });
}

async function reviseVendorReview({ reviewId, customerUserId, stars, comment }) {
  return db.withTransaction(async (client) => {
    const currentResult = await client.query(
      `SELECT * FROM vendor_reviews WHERE id = $1 AND customer_user_id = $2 AND revision_count = 0
       AND created_at >= NOW() - INTERVAL '7 days' FOR UPDATE`, [Number(reviewId), Number(customerUserId)]
    );
    const current = currentResult.rows[0];
    if (!current) return null;
    await client.query(
      `INSERT INTO vendor_review_revisions (review_id, previous_stars, previous_comment, revised_by_user_id)
       VALUES ($1,$2,$3,$4)`, [Number(reviewId), current.stars, current.comment, Number(customerUserId)]
    );
    const { rows } = await client.query(
      "UPDATE vendor_reviews SET stars = $2, comment = $3, revision_count = 1, revised_at = NOW() WHERE id = $1 RETURNING *",
      [Number(reviewId), stars, comment || null]
    );
    return rows[0] || null;
  });
}

async function replyToVendorReview({ reviewId, tenantId, actorUserId, reply }) {
  const { rows } = await db.pool.query(
    `UPDATE vendor_reviews SET vendor_reply = $4, vendor_replied_by_user_id = $3, vendor_replied_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND vendor_reply IS NULL RETURNING *`,
    [Number(reviewId), Number(tenantId), Number(actorUserId), reply]
  );
  return rows[0] || null;
}

async function createDispute({ ratingType, ratingId, reporterUserId, reason }) {
  const table = ratingType === "vendor_review" ? "vendor_reviews" : "user_trust_ratings";
  return db.withTransaction(async (client) => {
    const { rows } = await client.query("INSERT INTO rating_disputes (rating_type, rating_id, reporter_user_id, reason) VALUES ($1,$2,$3,$4) RETURNING *", [ratingType, Number(ratingId), Number(reporterUserId), reason]);
    await client.query(`UPDATE ${table} SET moderation_status = 'disputed' WHERE id = $1`, [Number(ratingId)]);
    return rows[0];
  });
}

module.exports = { maskCustomerName, countPublicVendorReviews, listVendorReviews, setReviewVisibility, createDispute, createVendorReview, findLinkedBookingsForTicket, findVendorReviewForVisit, findTrustRatingById, findVendorReviewById, findVendorReviewByTicketId, getVendorAggregate, listDisputes, listPublicVendorReviews, replyToVendorReview, resolveDispute, reviseVendorReview };

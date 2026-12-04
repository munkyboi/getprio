const bookingRepository = require("../repositories/bookings");
const customerBookingDetailEvents = require("./customerBookingDetailEvents");
const db = require("../config/db");
const ratingRepository = require("../repositories/ratings");
const { assertPublicTextFieldsAllowed } = require("./contentModeration");
const ticketRepository = require("../repositories/tickets");

function error(message, statusCode) { const next = new Error(message); next.statusCode = statusCode; return next; }
function stars(value) { const parsed = Number(value); if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) throw error("Rating must be between 1 and 5 stars.", 400); return parsed; }


function vendorReviewFields(body) {
  const score = stars(body?.stars);
  const comment = String(body?.comment || "").trim();
  if ([...comment].length > 500) throw error("Review comment must be 500 characters or fewer.", 400);
  assertPublicTextFieldsAllowed({ "Review comment": comment });
  return { stars: score, comment };
}

function linkedVisitMatches({ booking, ticket, userId }) {
  return ticket
    && String(booking.queueTicketId) === String(ticket._id)
    && String(booking.tenantId) === String(ticket.tenantId)
    && String(booking.locationId) === String(ticket.locationId)
    && String(booking.customerUserId) === String(userId)
    && String(ticket.userId) === String(userId);
}

async function findVerifiedBookingForTicket(ticket, userId, options = {}) {
  const links = await ratingRepository.findLinkedBookingsForTicket(ticket._id, options);
  if (links.length > 1) return { ambiguous: true, booking: null };
  if (links.length === 0) return { ambiguous: false, booking: null };
  const candidate = links[0];
  if (String(candidate.tenant_id) !== String(ticket.tenantId)
    || String(candidate.location_id) !== String(ticket.locationId)
    || String(candidate.customer_user_id) !== String(userId)) {
    return { ambiguous: true, booking: null };
  }
  const booking = options.lock
    ? await bookingRepository.findBookingByIdForUpdate(candidate.id, options)
    : await bookingRepository.findBookingById(candidate.id, options);
  return { ambiguous: !booking || !linkedVisitMatches({ booking, ticket, userId }), booking };
}

async function visitReview({ bookingId, ticketId, tenantId, customerUserId }, options = {}) {
  return ratingRepository.findVendorReviewForVisit({ bookingId, ticketId, tenantId, customerUserId }, options);
}

async function getBookingRating({ user, bookingId }) {
  const booking = await bookingRepository.findBookingById(bookingId);
  if (!booking || String(booking.customerUserId) !== String(user?._id)) throw error("Booking not found.", 404);
  let ticketId = null;
  if (booking.queueTicketId) {
    const ticket = await ticketRepository.findTicketById(booking.queueTicketId);
    const links = ticket ? await ratingRepository.findLinkedBookingsForTicket(ticket._id) : [];
    if (links.length !== 1 || !linkedVisitMatches({ booking, ticket, userId: user._id })) {
      return { eligible: false, rating: null };
    }
    ticketId = ticket._id;
  }
  const rating = await visitReview({ bookingId: booking._id, ticketId, tenantId: booking.tenantId, customerUserId: user._id });
  return { eligible: ["completed", "reviewed"].includes(booking.status), rating };
}

async function rateVendor({ user, bookingId, body }) {
  const booking = await bookingRepository.findBookingById(bookingId);
  if (!booking || String(booking.customerUserId) !== String(user?._id)) throw error("Booking not found.", 404);
  if (!["completed", "reviewed"].includes(booking.status)) throw error("The service must be completed before rating the vendor.", 409);
  const review = vendorReviewFields(body);
  try { return await db.withTransaction(async (client) => {
    const ticket = booking.queueTicketId
      ? await ticketRepository.findTicketByIdForUpdate(booking.queueTicketId, { client })
      : null;
    const current = await bookingRepository.findBookingByIdForUpdate(bookingId, { client });
    if (!current || String(current.customerUserId) !== String(user._id)) throw error("Booking not found.", 404);
    if (!["completed", "reviewed"].includes(current.status)) throw error("The service must be completed before rating the vendor.", 409);
    if (String(current.queueTicketId || "") !== String(booking.queueTicketId || "")) throw error("This visit changed. Refresh and try again.", 409);
    if (current.queueTicketId) {
      const links = ticket ? await ratingRepository.findLinkedBookingsForTicket(ticket._id, { client }) : [];
      if (links.length !== 1 || !linkedVisitMatches({ booking: current, ticket, userId: user._id })) {
        throw error("This booking's queue visit needs review by support.", 409);
      }
    }
    const existing = await visitReview({ bookingId: current._id, ticketId: ticket?._id, tenantId: current.tenantId }, { client });
    if (existing) throw error("You have already rated this booking.", 409);
    const created = await ratingRepository.createVendorReview({ bookingId: current._id, ticketId: null, tenantId: current.tenantId, customerUserId: user._id, ...review }, { client });
    await client.query("SELECT pg_notify($1, $2)", [customerBookingDetailEvents.CHANNEL, String(current._id)]);
    return created;
  }); }
  catch (next) { if (next?.code === "23505") throw error("You have already rated this booking.", 409); throw next; }
}

async function getQueueTicketRating({ user, lookupCode }) {
  const ticket = await ticketRepository.findTicketByLookupCode(String(lookupCode || "").trim().toUpperCase());
  if (!ticket || !ticket.userId || String(ticket.userId) !== String(user?._id)) {
    throw error("Queue ticket not found.", 404);
  }

  const linked = await findVerifiedBookingForTicket(ticket, user._id);
  if (linked.ambiguous) return { eligible: false, rating: null };
  const rating = await visitReview({ bookingId: linked.booking?._id, ticketId: ticket._id, tenantId: ticket.tenantId, customerUserId: user._id });
  return { eligible: ticket.status === "served", rating };
}

async function rateQueueTicket({ user, lookupCode, body }) {
  const ticket = await ticketRepository.findTicketByLookupCode(String(lookupCode || "").trim().toUpperCase());
  if (!ticket || !ticket.userId || String(ticket.userId) !== String(user?._id)) {
    throw error("Queue ticket not found.", 404);
  }
  if (ticket.status !== "served") {
    throw error("The queue service must be completed before rating the vendor.", 409);
  }

  const review = vendorReviewFields(body);
  try {
    return await db.withTransaction(async (client) => {
      const current = await ticketRepository.findTicketByIdForUpdate(ticket._id, { client });
      if (!current || !current.userId || String(current.userId) !== String(user._id)) throw error("Queue ticket not found.", 404);
      if (current.status !== "served") throw error("The queue service must be completed before rating the vendor.", 409);
      const linked = await findVerifiedBookingForTicket(current, user._id, { client, lock: true });
      if (linked.ambiguous) throw error("This queue visit needs review by support.", 409);
      const existing = await visitReview({ bookingId: linked.booking?._id, ticketId: current._id, tenantId: current.tenantId }, { client });
      if (existing) throw error("You have already rated this queue visit.", 409);
      const created = await ratingRepository.createVendorReview({
        bookingId: linked.booking?._id || null,
        ticketId: linked.booking ? null : current._id,
        tenantId: current.tenantId,
        customerUserId: user._id,
        ...review
      }, { client });
      if (linked.booking) await client.query("SELECT pg_notify($1, $2)", [customerBookingDetailEvents.CHANNEL, String(linked.booking._id)]);
      return created;
    });
  } catch (next) {
    if (next?.code === "23505") throw error("You have already rated this queue visit.", 409);
    throw next;
  }
}

async function rateCampaignUser() {
  throw error("Customer ratings have been retired. Ratings apply only to vendors.", 410);
}

async function disputeRating({ user, body }) {
  if (body?.ratingType === "user_trust") throw error("Customer ratings have been retired. Ratings apply only to vendors.", 410);
  const ratingType = body?.ratingType; if (ratingType !== "vendor_review") throw error("Choose a valid rating type.", 400);
  const reason = String(body?.reason || "").trim(); if (!reason || reason.length > 1000) throw error("Dispute reason is required and must be 1000 characters or fewer.", 400);
  const rating = await ratingRepository.findVendorReviewById(body.ratingId);
  if (!rating) throw error("Rating not found.", 404);
  const isParticipant = String(rating.customer_user_id) === String(user?._id);
  if (!isParticipant) throw error("Rating not found.", 404);
  if (new Date(rating.created_at).getTime() < Date.now() - 30 * 24 * 60 * 60 * 1000) throw error("The 30-day rating appeal window has closed.", 409);
  try { return await ratingRepository.createDispute({ ratingType, ratingId: body.ratingId, reporterUserId: user._id, reason }); }
  catch (next) { if (next?.code === "23505") throw error("You have already appealed this rating.", 409); throw next; }
}

async function rateOrganizerFromVendor() {
  throw error("Customer ratings have been retired. Ratings apply only to vendors.", 410);
}

async function reviseVendorReview({ user, reviewId, body }) {
  const { stars: score, comment } = vendorReviewFields(body);
  assertPublicTextFieldsAllowed({ "Review comment": comment });
  const review = await ratingRepository.reviseVendorReview({ reviewId, customerUserId: user._id, stars: score, comment });
  if (!review) throw error("This review can no longer be revised.", 409);
  return review;
}

async function replyToVendorReview({ user, tenant, reviewId, body }) {
  const reply = String(body?.reply || "").trim(); if (!reply || reply.length > 1000) throw error("Reply is required and must be 1000 characters or fewer.", 400);
  assertPublicTextFieldsAllowed({ "Vendor reply": reply });
  const review = await ratingRepository.replyToVendorReview({ reviewId, tenantId: tenant._id, actorUserId: user._id, reply });
  if (!review) throw error("This review cannot accept another reply.", 409);
  return review;
}

module.exports = { disputeRating, getBookingRating, getQueueTicketRating, rateCampaignUser, rateOrganizerFromVendor, rateQueueTicket, rateVendor, replyToVendorReview, reviseVendorReview };

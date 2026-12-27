const { createHash } = require("node:crypto");
const db = require("../config/db");
const bookings = require("../repositories/bookings");
const vendorBookingCustomers = require("../repositories/vendorBookingCustomers");
const outbox = require("../repositories/queueNotificationOutbox");
const notification = require("./notificationService");
const { bookingEmail } = require("./bookingEmailTemplates");
const { createBrandedEmail, surfaceEmailUrl } = require("./emailTemplates");

const BOOKING_EMAIL = "vendor_booking_created_email";
const GUEST_INVITATION = "vendor_booking_guest_invitation";

async function isRegistered(email, client) {
  const result = await client.query("SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1", [email]);
  return result.rows.length > 0;
}

function emailDigest(email) {
  return createHash("sha256").update(email).digest("hex");
}

async function enqueue(booking, { client }) {
  const email = booking.customerEmail;
  if (!email) return;
  const digest = emailDigest(email);
  const common = {
    tenantId: booking.tenantId,
    recipientKey: `email:${digest}`,
    channel: "email",
    payload: { bookingId: booking._id }
  };
  if (booking.notifyByEmail) {
    await outbox.enqueue({
      ...common, idempotencyKey: `vendor-booking:${booking._id}:created-email`, templateName: BOOKING_EMAIL
    }, { client });
  }
  if (!booking.customerUserId && !await isRegistered(email, client)) {
    await outbox.enqueue({
      ...common, idempotencyKey: `vendor-booking:guest-invitation:${digest}`, templateName: GUEST_INVITATION
    }, { client });
  }
}

function handles(intent) {
  return intent.channel === "email" && [BOOKING_EMAIL, GUEST_INVITATION].includes(intent.template_name);
}

async function dispatch(intent) {
  const booking = await bookings.findBookingById(intent.payload?.bookingId);
  const email = booking?.customerEmail;
  if (!email || String(booking.tenantId) !== String(intent.tenant_id)
    || intent.recipient_key !== `email:${emailDigest(email)}`) return;

  let copy;
  if (intent.template_name === GUEST_INVITATION) {
    if (booking.customerUserId || await isRegistered(email, db.pool)) return;
    copy = createBrandedEmail({
      subject: "Create your GetPrio account",
      message: "Sign up to book services with GetPrio.",
      actionLabel: "Create account",
      actionUrl: surfaceEmailUrl("customer", "/register")
    });
  } else {
    if (!booking.notifyByEmail || !["pending", "confirmed", "rescheduled"].includes(booking.status)
      || new Date(booking.scheduledStartAt).getTime() <= Date.now()
      || (booking.status === "pending" && !booking.paymentProofObjectKey && booking.pendingExpiresAt
        && new Date(booking.pendingExpiresAt).getTime() <= Date.now())) return;
    if (booking.customerUserId && !await vendorBookingCustomers.hasCurrentVerifiedEmail(booking.customerUserId, email)) return;
    copy = bookingEmail(booking, {
      subject: booking.status === "pending" ? "Booking awaiting payment verification" : "Your GetPrio booking",
      message: booking.status === "pending"
        ? "Your booking is pending until the vendor verifies the advance payment. Contact the vendor if you need payment instructions."
        : "Your booking details are below."
    });
  }
  await notification.sendEmail({
    to: email,
    ...copy,
    tenantId: intent.tenant_id,
    purpose: intent.template_name,
    outboxId: intent.id,
    idempotencyKey: intent.idempotency_key
  });
}

module.exports = { enqueue, handles, dispatch };

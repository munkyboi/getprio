const test = require("node:test");
const assert = require("node:assert/strict");
const { requireWithMocks } = require("./testSupport.cjs");

function fixture() {
  let registered = false;
  let canonical = true;
  let jobId = 0;
  const jobs = new Map();
  const sent = [];
  const booking = {
    _id: "101", tenantId: "32", customerUserId: null, customerEmail: "guest@example.com",
    customerName: "Guest example", reference: "BKG-TEST", status: "pending", notifyByEmail: false,
    scheduledStartAt: "2099-07-01T00:00:00.000Z", pendingExpiresAt: "2099-06-30T00:15:00.000Z"
  };
  const client = { query: async () => ({ rows: registered ? [{}] : [] }) };
  const service = requireWithMocks("../src/services/vendorBookingEmailService.js", {
    "../config/db": { pool: client },
    "../repositories/bookings": { findBookingById: async id => id === booking._id ? booking : null },
    "../repositories/vendorBookingCustomers": { hasCurrentVerifiedEmail: async () => canonical },
    "../repositories/queueNotificationOutbox": {
      enqueue: async data => {
        if (jobs.has(data.idempotencyKey)) return;
        jobs.set(data.idempotencyKey, {
          id: String(++jobId), idempotency_key: data.idempotencyKey, template_name: data.templateName,
          tenant_id: data.tenantId, channel: data.channel, payload: data.payload, recipient_key: data.recipientKey
        });
      }
    },
    "./notificationService": { sendEmail: async input => sent.push(input) }
  });
  return { service, booking, client, jobs, sent, setRegistered: () => { registered = true; },
    markEmailStale: () => { canonical = false; } };
}

test("guest invitations are deduplicated separately from opted-in booking mail", async () => {
  const { service, booking, client, jobs, sent } = fixture();
  await service.enqueue(booking, { client });
  await service.enqueue({ ...booking, _id: "102", tenantId: "44" }, { client });
  assert.equal(jobs.size, 1);
  const [invite] = jobs.values();
  assert.equal(service.handles(invite), true);
  assert.doesNotMatch(invite.idempotency_key, /guest@example/);
  await service.dispatch(invite);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /\/register/);
  assert.doesNotMatch(sent[0].text, /BKG-TEST|Guest example/);

  booking.notifyByEmail = true;
  await service.enqueue(booking, { client });
  const update = [...jobs.values()].find(job => job.template_name === "vendor_booking_created_email");
  await service.dispatch(update);
  assert.equal(sent.length, 2);
  assert.match(sent[1].subject, /awaiting payment verification/u);
  assert.match(sent[1].text, /BKG-TEST/);
  assert.equal(sent[1].idempotencyKey, update.idempotency_key);
});

test("signup suppresses a queued invitation and stale registered email suppresses booking mail", async () => {
  const { service, booking, client, jobs, sent, setRegistered, markEmailStale } = fixture();
  await service.enqueue(booking, { client });
  const [invite] = jobs.values();
  setRegistered();
  await service.dispatch(invite);
  booking.customerUserId = "82";
  booking.notifyByEmail = true;
  await service.enqueue(booking, { client });
  const update = [...jobs.values()].find(job => job.template_name === "vendor_booking_created_email");
  markEmailStale();
  await service.dispatch(update);
  assert.equal(sent.length, 0);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

const url = process.env.LINKED_VISIT_REVIEW_TEST_DATABASE_URL;

test('linked booking and ticket share one review on owned PostgreSQL', { skip: !url }, async t => {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.pathname, '/getprio_linked_review_test');
  process.env.DATABASE_URL = url;
  process.env.DATABASE_SSL = 'false';
  process.env.LOCAL_API_PROFILE = 'linked-review-own-pg';
  const db = require('../src/config/db');
  const ratings = require('../src/repositories/ratings');
  const service = require('../src/services/ratingService');
  const detailEvents = require('../src/services/customerBookingDetailEvents');
  const listener = new Client(url);
  await listener.connect();
  await listener.query(`LISTEN ${detailEvents.CHANNEL}`);
  const notifications = [];
  listener.on('notification', message => notifications.push(message));
  const tenantIds = [];
  const userIds = [];
  let sequence = 1000;

  async function fixture({ linked = true, ticketOwner = true, ticketTenant = true, secondBooking = false } = {}) {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 14);
    const user = (await db.pool.query('INSERT INTO users(name,email) VALUES($1,$2) RETURNING id',
      ['Review customer', `review-${suffix}@example.invalid`])).rows[0];
    const other = (await db.pool.query('INSERT INTO users(name,email) VALUES($1,$2) RETURNING id',
      ['Other customer', `other-${suffix}@example.invalid`])).rows[0];
    userIds.push(user.id, other.id);
    const tenant = (await db.pool.query('INSERT INTO tenants(name,slug) VALUES($1,$2) RETURNING id',
      ['Review vendor', `review-${suffix}`])).rows[0];
    tenantIds.push(tenant.id);
    const foreignTenant = !ticketTenant
      ? (await db.pool.query('INSERT INTO tenants(name,slug) VALUES($1,$2) RETURNING id',
        ['Other vendor', `other-${suffix}`])).rows[0]
      : null;
    if (foreignTenant) tenantIds.push(foreignTenant.id);
    const location = (await db.pool.query('INSERT INTO store_locations(tenant_id,name,slug) VALUES($1,$2,$3) RETURNING id',
      [tenant.id, 'Main', 'main'])).rows[0];
    const ticketLocation = foreignTenant
      ? (await db.pool.query('INSERT INTO store_locations(tenant_id,name,slug) VALUES($1,$2,$3) RETURNING id',
        [foreignTenant.id, 'Other', 'main'])).rows[0]
      : location;
    const vendorService = (await db.pool.query('INSERT INTO vendor_services(tenant_id,name,slug,duration_minutes) VALUES($1,$2,$3,$4) RETURNING id',
      [tenant.id, 'Consultation', 'consultation', 30])).rows[0];
    const ticket = (await db.pool.query(`INSERT INTO tickets(tenant_id,location_id,user_id,ticket_number,sequence,date_key,queue_date_key,lookup_code,customer_name,status)
      VALUES($1,$2,$3,$4,$5,'2026-12-04','2026-12-04',$6,'Review customer','served') RETURNING id,lookup_code`,
      [foreignTenant?.id || tenant.id, ticketLocation.id, ticketOwner ? user.id : other.id,
        `R${sequence}`, sequence++, `RV${suffix.toUpperCase()}`])).rows[0];
    const booking = (await db.pool.query(`INSERT INTO bookings(reference,tenant_id,location_id,service_id,customer_user_id,customer_name,scheduled_start_at,scheduled_end_at,status,queue_ticket_id)
      VALUES($1,$2,$3,$4,$5,'Review customer',NOW()-INTERVAL '1 hour',NOW()-INTERVAL '30 minutes','completed',$6) RETURNING id`,
      [`BK${suffix.toUpperCase()}`, tenant.id, location.id, vendorService.id, user.id, linked ? ticket.id : null])).rows[0];
    if (secondBooking) {
      await db.pool.query(`INSERT INTO bookings(reference,tenant_id,location_id,service_id,customer_user_id,customer_name,scheduled_start_at,scheduled_end_at,status,queue_ticket_id)
        VALUES($1,$2,$3,$4,$5,'Review customer',NOW()-INTERVAL '1 hour',NOW()-INTERVAL '30 minutes','completed',$6)`,
      [`B2${suffix.toUpperCase()}`, tenant.id, location.id, vendorService.id, user.id, ticket.id]);
    }
    return { user: { _id: String(user.id) }, other: { _id: String(other.id) }, tenantId: tenant.id, bookingId: String(booking.id), ticketId: String(ticket.id), lookupCode: ticket.lookup_code };
  }

  try {
    await t.test('opposite-path concurrent submissions serialize to one booking-source row', async () => {
      const visit = await fixture();
      await new Promise(resolve => setTimeout(resolve, 30));
      const before = notifications.filter(message => message.payload === visit.bookingId).length;
      const attempts = await Promise.allSettled([
        service.rateVendor({ user: visit.user, bookingId: visit.bookingId, body: { stars: 5, comment: 'Booking' } }),
        service.rateQueueTicket({ user: visit.user, lookupCode: visit.lookupCode, body: { stars: 4, comment: 'Ticket' } })
      ]);
      assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
      assert.equal(attempts.filter(item => item.status === 'rejected' && item.reason.statusCode === 409).length, 1);
      const rows = (await db.pool.query('SELECT * FROM vendor_reviews WHERE booking_id=$1 OR ticket_id=$2', [visit.bookingId, visit.ticketId])).rows;
      assert.equal(rows.length, 1);
      assert.equal(String(rows[0].booking_id), visit.bookingId);
      assert.equal(rows[0].ticket_id, null);
      const bookingRead = await service.getBookingRating({ user: visit.user, bookingId: visit.bookingId });
      const ticketRead = await service.getQueueTicketRating({ user: visit.user, lookupCode: visit.lookupCode });
      assert.equal(bookingRead.rating.id, rows[0].id);
      assert.equal(ticketRead.rating.id, rows[0].id);
      assert.equal((await ratings.getVendorAggregate(visit.tenantId)).count, 1);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(notifications.filter(message => message.payload === visit.bookingId).length, before + 1);
    });

    await t.test('legacy pair stays stored, owner reads earliest and public views count once', async () => {
      const visit = await fixture();
      const old = (await db.pool.query(`INSERT INTO vendor_reviews(booking_id,tenant_id,customer_user_id,stars,comment,created_at)
        VALUES($1,$2,$3,5,'First review',NOW()-INTERVAL '2 hours') RETURNING id`,
      [visit.bookingId, visit.tenantId, visit.user._id])).rows[0];
      await db.pool.query(`INSERT INTO vendor_reviews(ticket_id,tenant_id,customer_user_id,stars,comment,created_at)
        VALUES($1,$2,$3,1,'Later duplicate',NOW()-INTERVAL '1 hour')`,
      [visit.ticketId, visit.tenantId, visit.user._id]);
      assert.equal((await service.getBookingRating({ user: visit.user, bookingId: visit.bookingId })).rating.id, old.id);
      assert.equal((await service.getQueueTicketRating({ user: visit.user, lookupCode: visit.lookupCode })).rating.id, old.id);
      assert.equal((await ratings.getVendorAggregate(visit.tenantId)).count, 1);
      assert.equal(await ratings.countPublicVendorReviews(visit.tenantId), 1);
      assert.deepEqual((await ratings.listPublicVendorReviews(visit.tenantId)).map(row => row.comment), ['First review']);
      assert.equal((await ratings.listVendorReviews(visit.tenantId, 10, 0)).length, 2);
      await ratings.setReviewVisibility(visit.tenantId, old.id, false);
      assert.equal(await ratings.countPublicVendorReviews(visit.tenantId), 0);
      assert.equal((await ratings.getVendorAggregate(visit.tenantId)).count, 1);
      await assert.rejects(service.rateVendor({ user: visit.user, bookingId: visit.bookingId, body: { stars: 3 } }), { statusCode: 409 });
      await assert.rejects(service.rateQueueTicket({ user: visit.user, lookupCode: visit.lookupCode, body: { stars: 3 } }), { statusCode: 409 });
    });

    await t.test('mismatched owner or tenant and ambiguous links reject without disclosure', async () => {
      for (const options of [{ ticketOwner: false }, { ticketTenant: false }, { secondBooking: true }]) {
        const visit = await fixture(options);
        await assert.rejects(service.rateVendor({ user: visit.user, bookingId: visit.bookingId, body: { stars: 3 } }), { statusCode: 409 });
        if (options.ticketOwner !== false) {
          await assert.rejects(service.rateQueueTicket({ user: visit.user, lookupCode: visit.lookupCode, body: { stars: 3 } }), { statusCode: 409 });
        }
        assert.equal((await service.getBookingRating({ user: visit.user, bookingId: visit.bookingId })).rating, null);
        assert.equal((await db.pool.query('SELECT count(*)::int AS count FROM vendor_reviews WHERE booking_id=$1 OR ticket_id=$2', [visit.bookingId, visit.ticketId])).rows[0].count, 0);
        await assert.rejects(service.getBookingRating({ user: visit.other, bookingId: visit.bookingId }), { statusCode: 404 });
      }
    });

    await t.test('unlinked queue and booking keep separate source uniqueness and 409 on repeats', async () => {
      const visit = await fixture({ linked: false });
      await new Promise(resolve => setTimeout(resolve, 30));
      const before = notifications.filter(message => message.payload === visit.bookingId).length;
      const queueReview = await service.rateQueueTicket({ user: visit.user, lookupCode: visit.lookupCode, body: { stars: 4 } });
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(notifications.filter(message => message.payload === visit.bookingId).length, before);
      const bookingReview = await service.rateVendor({ user: visit.user, bookingId: visit.bookingId, body: { stars: 5 } });
      assert.equal(String(queueReview.ticket_id), visit.ticketId);
      assert.equal(String(bookingReview.booking_id), visit.bookingId);
      await assert.rejects(service.rateQueueTicket({ user: visit.user, lookupCode: visit.lookupCode, body: { stars: 4 } }), { statusCode: 409 });
      await assert.rejects(service.rateVendor({ user: visit.user, bookingId: visit.bookingId, body: { stars: 5 } }), { statusCode: 409 });
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(notifications.filter(message => message.payload === visit.bookingId).length, before + 1);
      assert.equal((await ratings.getVendorAggregate(visit.tenantId)).count, 2);
    });
    await t.test('a rolled-back notification is not delivered', async () => {
      const marker = String(Date.now());
      await assert.rejects(db.withTransaction(async client => {
        await client.query('SELECT pg_notify($1,$2)', [detailEvents.CHANNEL, marker]);
        throw new Error('forced rollback');
      }), /forced rollback/);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(notifications.some(message => message.payload === marker), false);
    });
  } finally {
    await listener.end();
    for (const id of tenantIds) await db.pool.query('DELETE FROM tenants WHERE id=$1', [id]);
    for (const id of userIds) await db.pool.query('DELETE FROM users WHERE id=$1', [id]);
    await db.pool.end();
  }
});

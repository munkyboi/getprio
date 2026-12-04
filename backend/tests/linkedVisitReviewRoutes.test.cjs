const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');

const url = process.env.LINKED_VISIT_REVIEW_ROUTE_TEST_DATABASE_URL;

function requireWithMocks(targetPath, mocks) {
  const target = require.resolve(targetPath);
  const originals = new Map();
  try {
    for (const [request, exports] of Object.entries(mocks)) {
      const resolved = require.resolve(request, { paths: [path.dirname(target)] });
      originals.set(resolved, require.cache[resolved]);
      require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
    }
    delete require.cache[target];
    return require(target);
  } finally {
    delete require.cache[target];
    for (const [resolved, original] of originals) {
      if (original) require.cache[resolved] = original;
      else delete require.cache[resolved];
    }
  }
}

async function readBookingEvent(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let contents = '';
  try {
    for (let count = 0; count < 20; count++) {
      const { value, done } = await reader.read();
      if (done) break;
      contents += decoder.decode(value, { stream: true });
      const match = /event: booking\ndata: ([^\n]+)/.exec(contents);
      if (match) return JSON.parse(match[1]);
    }
    throw new Error('Booking stream did not send a snapshot.');
  } finally {
    await reader.cancel();
  }
}

test('account booking and ticket review routes return only persisted owner review', { skip: !url }, async () => {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.pathname, '/getprio_linked_review_test');
  process.env.DATABASE_URL = url;
  process.env.DATABASE_SSL = 'false';
  process.env.LOCAL_API_PROFILE = 'linked-review-route-own-pg';
  const db = require('../src/config/db');
  const suffix = randomUUID().replaceAll('-', '').slice(0, 14);
  const ids = { users: [], tenant: null };
  let server;
  try {
    for (const label of ['Owner', 'Other']) {
      const user = (await db.pool.query('INSERT INTO users(name,email) VALUES($1,$2) RETURNING id',
        [label, `${label.toLowerCase()}-${suffix}@example.invalid`])).rows[0];
      ids.users.push(user.id);
    }
    ids.tenant = (await db.pool.query('INSERT INTO tenants(name,slug) VALUES($1,$2) RETURNING id',
      ['Review route vendor', `review-route-${suffix}`])).rows[0].id;
    const location = (await db.pool.query('INSERT INTO store_locations(tenant_id,name,slug) VALUES($1,$2,$3) RETURNING id',
      [ids.tenant, 'Main', 'main'])).rows[0];
    const vendorService = (await db.pool.query('INSERT INTO vendor_services(tenant_id,name,slug,duration_minutes) VALUES($1,$2,$3,$4) RETURNING id',
      [ids.tenant, 'Consultation', 'consultation', 30])).rows[0];
    const lookupCode = `RR${suffix.toUpperCase()}`;
    const ticket = (await db.pool.query(`INSERT INTO tickets(tenant_id,location_id,user_id,ticket_number,sequence,date_key,queue_date_key,lookup_code,customer_name,status)
      VALUES($1,$2,$3,'R001',999,'2026-12-04','2026-12-04',$4,'Owner','served') RETURNING id`,
      [ids.tenant, location.id, ids.users[0], lookupCode])).rows[0];
    const booking = (await db.pool.query(`INSERT INTO bookings(reference,tenant_id,location_id,service_id,customer_user_id,customer_name,scheduled_start_at,scheduled_end_at,status,queue_ticket_id)
      VALUES($1,$2,$3,$4,$5,'Owner',NOW()-INTERVAL '1 hour',NOW()-INTERVAL '30 minutes','completed',$6) RETURNING id`,
      [`RRB${suffix.toUpperCase()}`, ids.tenant, location.id, vendorService.id, ids.users[0], ticket.id])).rows[0];
    const router = requireWithMocks('../src/routes/accountRoutes.js', {
      '../middleware/auth': {
        authenticate(req, _res, next) { req.user = { _id: String(req.get('x-test-user') || '') }; next(); },
        revalidateAuthenticatedUser: async req => {
          if (req.get('x-test-revalidate-user')) req.user = { _id: req.get('x-test-revalidate-user') };
        },
        assertTenantPermission: () => {}
      },
      '../middleware/asyncHandler': handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next),
      '../services/bookingService': { expirePendingBookingsForCustomer: async () => {} },
      '../services/bookingSelectionServiceV4': { publicDetails: async () => null }
    });
    const app = express();
    app.use(express.json());
    app.use('/api/account', router);
    app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ message: error.message }));
    const routePort = Number(process.env.LINKED_VISIT_REVIEW_ROUTE_PORT || 0);
    server = await new Promise(resolve => { const listener = app.listen(routePort, '127.0.0.1', () => resolve(listener)); });
    const base = `http://127.0.0.1:${server.address().port}/api/account`;
    const request = (path, userId, options = {}) => fetch(`${base}${path}`, {
      ...options,
      headers: { 'x-test-user': String(userId), ...(options.headers || {}) }
    });

    const ownerBefore = await request(`/bookings/${booking.id}`, ids.users[0]);
    assert.equal(ownerBefore.status, 200);
    assert.deepEqual((await ownerBefore.json()).ratingStatus, { eligible: true, rating: null });
    const foreign = await request(`/bookings/${booking.id}`, ids.users[1]);
    assert.equal(foreign.status, 404);
    assert.equal((await request(`/tickets/${lookupCode}/rating`, ids.users[1])).status, 404);
    assert.equal((await request(`/bookings/${booking.id}/stream`, ids.users[1])).status, 404);
    assert.equal((await request(`/bookings/${booking.id}/stream`, ids.users[0], {
      headers: { 'x-test-revalidate-user': String(ids.users[1]) }
    })).status, 404);

    const submitted = await request(`/bookings/${booking.id}/rating`, ids.users[0], {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stars: 5, comment: 'Saved once' })
    });
    assert.equal(submitted.status, 201);
    const reviewId = (await submitted.json()).rating.id;
    const ownerAfter = await request(`/bookings/${booking.id}`, ids.users[0]);
    assert.equal((await ownerAfter.json()).ratingStatus.rating.id, reviewId);
    const ticketRating = await request(`/tickets/${lookupCode}/rating`, ids.users[0]);
    assert.equal((await ticketRating.json()).rating.id, reviewId);
    const streamController = new AbortController();
    const stream = await request(`/bookings/${booking.id}/stream`, ids.users[0], { signal: streamController.signal });
    assert.equal(stream.status, 200);
    assert.equal((await readBookingEvent(stream)).ratingStatus.rating.id, reviewId);
    streamController.abort();
    const secondSubmission = await request(`/tickets/${lookupCode}/rating`, ids.users[0], {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stars: 1 })
    });
    assert.equal(secondSubmission.status, 409);
    assert.equal((await db.pool.query('SELECT count(*)::int AS count FROM vendor_reviews WHERE booking_id=$1 OR ticket_id=$2',
      [booking.id, ticket.id])).rows[0].count, 1);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (ids.tenant) await db.pool.query('DELETE FROM tenants WHERE id=$1', [ids.tenant]);
    for (const id of ids.users) await db.pool.query('DELETE FROM users WHERE id=$1', [id]);
    await db.pool.end();
  }
});

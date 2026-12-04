const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');

function withMocks(targetPath, mocks) {
  const target = require.resolve(targetPath);
  const original = Module._load;
  const replacements = new Map(Object.entries(mocks));
  Module._load = (...args) => {
    const [request, parent] = args;
    if (parent?.filename === target && replacements.has(request)) return replacements.get(request);
    return Reflect.apply(original, Module, args);
  };
  try {
    delete require.cache[target];
    return require(target);
  } finally {
    Module._load = original;
    delete require.cache[target];
  }
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const booking = (changes = {}) => ({
  _id: '42', customerUserId: '7', tenantId: '2', tenantSlug: 'vendor', locationId: '3',
  locationSlug: 'main', status: 'confirmed', reference: 'BKG-42',
  scheduledStartAt: '2026-12-05T09:00:00.000Z', ...changes
});

function routeHarness() {
  const state = { booking: booking(), userId: '7', revoked: false, capped: false,
    ratingStatus: { eligible: false, rating: null }, ratingReads: 0,
    subscriptions: [], releases: 0, reads: 0, expiryCalls: 0, writes: [] };
  const router = withMocks('../src/routes/accountRoutes.js', {
    '../middleware/asyncHandler': fn => fn,
    '../middleware/auth': {
      authenticate: (_req, _res, next) => next(),
      revalidateAuthenticatedUser: async req => {
        if (state.revoked) throw Object.assign(new Error('revoked'), { statusCode: 401 });
        req.user = { _id: state.userId };
      }
    },
    '../middleware/moderatePublicText': { moderatePublicText: (_req, _res, next) => next() },
    '../repositories/bookings': { findBookingById: async () => { state.reads++; return state.booking; } },
    '../services/bookingSelectionServiceV4': { publicDetails: async () => {
      state.onResourceDetail?.();
      return null;
    } },
    '../services/bookingService': { expirePendingBookingsForCustomer: async () => {
      state.expiryCalls++;
      state.onExpire?.();
    } },
    '../services/ratingService': { getBookingRating: async () => {
      state.ratingReads++;
      return state.ratingStatus;
    } },
    '../services/customerBookingDetailEvents': {
      acquire: () => state.capped ? null : () => { state.releases++; },
      subscribe: (_id, handler) => {
        state.subscriptions.push(handler);
        return () => { state.subscriptions = state.subscriptions.filter(fn => fn !== handler); };
      },
      coalesceRead: (_id, loader) => loader()
    },
    '../config/db': { pool: { query: async () => ({
      rows: state.booking ? [{ customer_user_id: state.booking.customerUserId }] : []
    }) } }
  });
  const route = router.stack.find(layer => layer.route?.path === '/bookings/:bookingId/stream');
  assert.ok(route);
  const req = new EventEmitter();
  req.params = { bookingId: '42' }; req.user = { _id: '7' }; req.ip = '127.0.0.1';
  const res = new EventEmitter();
  res.headersSent = false; res.writableEnded = false; res.headers = {};
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.flushHeaders = () => { res.headersSent = true; };
  res.write = value => { state.writes.push(value); return !state.backpressure; };
  res.end = () => { res.writableEnded = true; res.emit('close'); };
  res.status = value => { res.statusCode = value; return res; };
  res.set = (key, value) => { res.headers[key] = value; return res; };
  res.json = value => { res.body = value; return res; };
  return { state, req, res, handler: route.route.stack.at(-1).handle,
    signal: async () => { for (const handler of state.subscriptions) handler(); await tick(); await tick(); } };
}

test('owner stream sends initial and changed booking, suppresses duplicates, and ends on session loss', async () => {
  const h = routeHarness();
  await h.handler(h.req, h.res);
  assert.equal(h.res.headers['Content-Type'], 'text/event-stream; charset=utf-8');
  assert.equal(h.state.writes.length, 1);
  const initial = JSON.parse(h.state.writes[0].split('data: ')[1]);
  assert.equal(initial.booking.status, 'confirmed');
  assert.deepEqual(initial.ratingStatus, { eligible: false, rating: null });
  await h.signal();
  assert.equal(h.state.writes.length, 1);
  h.state.booking = booking({ status: 'canceled' });
  await h.signal();
  assert.equal(JSON.parse(h.state.writes[1].split('data: ')[1]).booking.status, 'canceled');
  h.state.revoked = true;
  await h.signal();
  assert.equal(h.res.writableEnded, true);
  assert.equal(h.state.releases, 1);
  assert.equal(h.state.subscriptions.length, 0);
});

test('review status changes send an owner-scoped booking snapshot without changing the booking row', async () => {
  const h = routeHarness();
  await h.handler(h.req, h.res);
  h.state.ratingStatus = { eligible: false, rating: { id: 'review-1', stars: 5 } };
  await h.signal();
  assert.equal(h.state.writes.length, 2);
  const updated = JSON.parse(h.state.writes[1].split('data: ')[1]);
  assert.equal(updated.booking.reference, 'BKG-42');
  assert.deepEqual(updated.ratingStatus, { eligible: false, rating: { id: 'review-1', stars: 5 } });
  const ownerRatingReads = h.state.ratingReads;
  h.state.userId = '8';
  await h.signal();
  assert.equal(h.res.writableEnded, true);
  assert.equal(h.state.ratingReads, ownerRatingReads);
  assert.equal(h.state.writes.length, 2);
});

test('owner change or deletion closes a live stream without disclosing the replacement', async () => {
  for (const next of [booking({ customerUserId: '8' }), null]) {
    const h = routeHarness();
    await h.handler(h.req, h.res);
    h.state.booking = next;
    await h.signal();
    assert.equal(h.res.writableEnded, true);
    assert.equal(h.state.writes.length, 1);
  }
});

test('ownership transferred during snapshot assembly is rechecked before headers', async () => {
  const h = routeHarness();
  h.state.onResourceDetail = () => { h.state.booking = booking({ customerUserId: '8' }); };
  await assert.rejects(h.handler(h.req, h.res), { statusCode: 404 });
  assert.equal(h.res.headersSent, false);
  assert.equal(h.state.writes.length, 0);
});

test('recovery refreshes related service and location fields without a booking-row event', async () => {
  const h = routeHarness();
  await h.handler(h.req, h.res);
  h.state.booking = booking({ serviceName: 'Updated service', customerSelfCheckInEnabled: false });
  await h.signal();
  const updated = JSON.parse(h.state.writes[1].split('data: ')[1]).booking;
  assert.equal(updated.serviceName, 'Updated service');
  assert.equal(updated.customerSelfCheckInEnabled, false);
  h.res.emit('close');
});

test('pending booking expiry is checked when due and not repeated after transition', async () => {
  const h = routeHarness();
  h.state.booking = booking({ status: 'pending', pendingExpiresAt: new Date(Date.now() - 1000).toISOString() });
  h.state.onExpire = () => { h.state.booking = booking({ status: 'canceled' }); };
  await h.handler(h.req, h.res);
  assert.equal(h.state.expiryCalls, 1);
  assert.equal(JSON.parse(h.state.writes[0].split('data: ')[1]).booking.status, 'canceled');
  await h.signal();
  assert.equal(h.state.expiryCalls, 1);
  h.res.emit('close');
});

test('check-in reminder work remains due-driven after removing booking GET polling', async () => {
  const h = routeHarness();
  const scheduledStartAt = new Date(Date.now() + 5 * 60_000).toISOString();
  h.state.booking = booking({ scheduledStartAt });
  h.state.onExpire = () => { h.state.booking = booking({ scheduledStartAt,
    checkInWindowNotifiedAt: new Date().toISOString() }); };
  await h.handler(h.req, h.res);
  assert.equal(h.state.expiryCalls, 1);
  await h.signal();
  assert.equal(h.state.expiryCalls, 1);
  h.res.emit('close');
});

test('non-owner and connection cap fail before SSE headers', async () => {
  const foreign = routeHarness();
  foreign.state.booking = booking({ customerUserId: '8' });
  await assert.rejects(foreign.handler(foreign.req, foreign.res), { statusCode: 404 });
  assert.equal(foreign.res.headersSent, false);
  const capped = routeHarness();
  capped.state.capped = true;
  await capped.handler(capped.req, capped.res);
  assert.equal(capped.res.statusCode, 429);
  assert.equal(capped.res.headers['Retry-After'], '30');
  assert.equal(capped.res.headersSent, false);
  const revoked = routeHarness();
  revoked.state.revoked = true;
  await assert.rejects(revoked.handler(revoked.req, revoked.res), { statusCode: 401 });
  assert.equal(revoked.res.headersSent, false);
  assert.equal(revoked.state.releases, 1);
});

test('stream closes and frees its slot on response backpressure', async () => {
  const h = routeHarness();
  h.state.backpressure = true;
  await h.handler(h.req, h.res);
  assert.equal(h.res.writableEnded, true);
  assert.equal(h.state.releases, 1);
  assert.equal(h.state.subscriptions.length, 0);
});

test('process fanout caps connections, uses one listener, and coalesces reads', async () => {
  const listener = new EventEmitter();
  const sql = [];
  listener.query = async query => { sql.push(query); return { rows: [] }; };
  listener.release = () => {};
  let connects = 0;
  const events = withMocks('../src/services/customerBookingDetailEvents.js', {
    '../config/db': { pool: { connect: async () => { connects++; return listener; } } }
  });
  const slots = Array.from({ length: 4 }, () => events.acquire('ip', 'user'));
  assert.ok(slots.every(Boolean));
  assert.equal(events.acquire('ip', 'user'), null);
  const extraSlots = Array.from({ length: 146 }, (_, index) => events.acquire(`ip-${index}`, `user-${index}`));
  assert.ok(extraSlots.every(Boolean));
  assert.equal(events.acquire('another-ip', 'another-user'), null);
  const seen = [];
  const first = events.subscribe('42', () => seen.push('first'));
  const second = events.subscribe('42', () => seen.push('second'));
  await tick(); await tick();
  assert.equal(connects, 1);
  assert.deepEqual(sql, [`LISTEN ${events.CHANNEL}`]);
  listener.emit('notification', { channel: events.CHANNEL, payload: '42' });
  assert.deepEqual(seen.slice(-2), ['first', 'second']);
  let reads = 0;
  const [one, two] = await Promise.all([events.coalesceRead('42', async () => ++reads),
    events.coalesceRead('42', async () => ++reads)]);
  assert.equal(reads, 1); assert.equal(one, two);
  first(); second(); slots.forEach(release => release()); extraSlots.forEach(release => release());
  await tick();
  assert.equal(sql.at(-1), `UNLISTEN ${events.CHANNEL}`);
});

test('a quiet booking receives a bounded recovery signal without a database notification', async () => {
  const listener = new EventEmitter();
  listener.query = async () => ({ rows: [] });
  listener.release = () => {};
  const events = withMocks('../src/services/customerBookingDetailEvents.js', {
    '../config/db': { pool: { connect: async () => listener } }
  });
  let signals = 0;
  const unsubscribe = events.subscribe('42', () => { signals++; });
  try {
    await tick(); await tick();
    const initial = signals;
    await new Promise(resolve => setTimeout(resolve, events.RECOVERY_MS + 1200));
    assert.ok(signals > initial);
  } finally { unsubscribe(); }
});

test('database trigger notifies another connection after commit, never after rollback',
  { skip: !process.env.CUSTOMER_BOOKING_SSE_TEST_DATABASE_URL }, async () => {
    const url = new URL(process.env.CUSTOMER_BOOKING_SSE_TEST_DATABASE_URL);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.pathname, '/getprio_test');
    const { Pool } = require('pg');
    const schema = `customer_booking_sse_${randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({ connectionString: url.toString(), options: `-c search_path=${schema}`, max: 4 });
    const listener = await pool.connect();
    const received = [];
    let child;
    let childOutput = '';
    listener.on('notification', event => received.push(event.payload));
    try {
      await pool.query(`CREATE SCHEMA ${schema}; CREATE TABLE bookings(id bigint PRIMARY KEY,queue_ticket_id bigint);
        CREATE TABLE tickets(id bigint PRIMARY KEY,status text NOT NULL);`);
      const migration = readFileSync(join(__dirname, '../../database/migrations/20261203_add_customer_booking_detail_notifications.sql'), 'utf8');
      await pool.query(migration);
      await pool.query(migration);
      await listener.query('LISTEN getprio_customer_booking_detail_v1');
      const childSource = `const {Client}=require('pg');
        const client=new Client({connectionString:process.env.CUSTOMER_BOOKING_SSE_TEST_DATABASE_URL});
        client.on('notification',message=>process.stdout.write('EVENT:'+message.payload+'\\n'));
        client.connect().then(()=>client.query('LISTEN getprio_customer_booking_detail_v1'))
          .then(()=>process.stdout.write('READY\\n')).catch(error=>{console.error(error);process.exit(1)});`;
      child = spawn(process.execPath, ['-e', childSource], {
        cwd: join(__dirname, '../..'), env: process.env, stdio: ['ignore', 'pipe', 'pipe']
      });
      child.stdout.on('data', chunk => { childOutput += chunk.toString(); });
      const until = async predicate => {
        for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.ok(predicate(), 'Timed out waiting for the second process');
      };
      await until(() => childOutput.includes('READY\n'));
      const writer = await pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('INSERT INTO bookings(id) VALUES(42)');
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(received, []);
        await writer.query('ROLLBACK');
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(received, []);
        assert.equal(childOutput.includes('EVENT:'), false);
        await writer.query('INSERT INTO bookings(id) VALUES(42)');
        await until(() => childOutput.includes('EVENT:42\n'));
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(received, ['42']);
        await writer.query("INSERT INTO tickets(id,status) VALUES(9,'waiting')");
        await writer.query('UPDATE bookings SET queue_ticket_id=9 WHERE id=42');
        await writer.query("UPDATE tickets SET status='called' WHERE id=9");
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(received, ['42', '42', '42']);
        await writer.query('DELETE FROM bookings WHERE id=42');
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(received, ['42', '42', '42', '42']);
      } finally { writer.release(); }
    } finally {
      child?.kill();
      await listener.query('UNLISTEN getprio_customer_booking_detail_v1');
      listener.release();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
  });

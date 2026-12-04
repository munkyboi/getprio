const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { randomUUID } = require('node:crypto');

function withMocks(targetPath, mocks) {
  const target = require.resolve(targetPath);
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === target && Object.hasOwn(mocks, request)) return mocks[request];
    return original.call(this, request, parent, isMain);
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
const publicStatus = revision => ({ revision: String(revision), enabled: true, forceScreen: false, message: 'Maintenance soon' });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('anonymous maintenance stream sends only public status, deduplicates revisions, and releases its slot', async () => {
  let active = 0, handler;
  let status = publicStatus(2);
  const router = withMocks('../src/routes/publicRoutes.js', {
    '../middleware/asyncHandler': fn => fn,
    '../services/platformMaintenanceEvents': {
      acquire: () => { active++; return () => { active--; }; },
      subscribe: fn => { handler = fn; return () => { handler = null; }; }
    },
    '../services/platformMaintenanceService': { publicStatus: async () => status }
  });
  const route = router.stack.find(layer => layer.route?.path === '/maintenance/stream');
  assert.ok(route);
  const req = new EventEmitter();
  req.ip = '127.0.0.1'; req.socket = { remoteAddress: '127.0.0.1' };
  const res = new EventEmitter();
  const chunks = [];
  let headersFlushed = false;
  let backpressure = false;
  res.status = code => { res.statusCode = code; return res; };
  res.set = headers => { res.headers = headers; return res; };
  res.flushHeaders = () => { headersFlushed = true; };
  res.write = chunk => { chunks.push(chunk); return !backpressure; };
  res.end = () => { res.writableEnded = true; res.emit('close'); };
  await route.route.stack.at(-1).handle(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(headersFlushed, true);
  assert.equal(res.headers['Content-Type'], 'text/event-stream; charset=utf-8');
  assert.deepEqual(JSON.parse(chunks[0].split('data: ')[1]), publicStatus(2));
  handler({ ...publicStatus(2), actorId: 'must-not-leak' });
  assert.equal(chunks.length, 1);
  handler({ ...publicStatus(3), actorId: 'must-not-leak' });
  assert.equal(chunks.length, 2);
  assert.deepEqual(JSON.parse(chunks[1].split('data: ')[1]), publicStatus(3));
  backpressure = true;
  handler(publicStatus(4));
  assert.equal(res.writableEnded, true);
  assert.equal(active, 0);
  assert.equal(handler, null);
});

test('maintenance stream connection cap rejects with 429 before SSE headers', async () => {
  const router = withMocks('../src/routes/publicRoutes.js', {
    '../middleware/asyncHandler': fn => fn,
    '../services/platformMaintenanceEvents': { acquire: () => null },
  });
  const route = router.stack.find(layer => layer.route?.path === '/maintenance/stream');
  const req = { ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } };
  const res = { status(code) { this.statusCode = code; return this; },
    set(key, value) { this.headers ??= {}; this.headers[key] = value; return this; },
    json(body) { this.body = body; return this; } };
  await route.route.stack.at(-1).handle(req, res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['Retry-After'], '30');
  assert.equal(res.headers['Content-Type'], undefined);
});

test('maintenance connection limits preserve process capacity, fairness and private diagnostics', () => {
  const events = withMocks('../src/services/platformMaintenanceEvents.js', {
    '../config/db': { pool: {} },
    './platformMaintenanceService': {}
  });
  const oldWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  const releases = [];
  try {
    for (let i = 0; i < 8; i++) releases.push(events.acquire('sensitive-network'));
    assert.ok(releases.every(Boolean));
    assert.equal(events.acquire('sensitive-network'), null);
    assert.equal(events.acquire('sensitive-network'), null);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][1].scope, 'network');
    assert.equal(JSON.stringify(warnings).includes('sensitive-network'), false);

    for (let i = 0; i < 142; i++) releases.push(events.acquire(`other-${i}`));
    assert.ok(releases.every(Boolean));
    assert.equal(events.acquire('new-network'), null);
    assert.equal(events.acquire('new-network'), null);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1][1].scope, 'process');
    assert.equal(warnings[1][1].connections, 150);
    releases[0]();
    releases[0]();
    const reopened = events.acquire('new-network');
    assert.ok(reopened);
    assert.equal(events.acquire('another-network'), null);
    reopened();
  } finally {
    releases.forEach(release => release?.());
    console.warn = oldWarn;
  }
});

test('maintenance limits share the IPv6 network bucket', () => {
  const { ipKeyGenerator } = require('express-rate-limit');
  const events = withMocks('../src/services/platformMaintenanceEvents.js', {
    '../config/db': { pool: {} },
    './platformMaintenanceService': {}
  });
  const bucket = ipKeyGenerator('2001:db8:abcd:1200::1');
  const sameBucket = ipKeyGenerator('2001:db8:abcd:12ff::2');
  const otherBucket = ipKeyGenerator('2001:db8:abcd:1300::1');
  assert.equal(bucket, sameBucket);
  assert.notEqual(bucket, otherBucket);
  const releases = Array.from({ length: 8 }, () => events.acquire(bucket));
  const oldWarn = console.warn;
  console.warn = () => {};
  try {
    assert.ok(releases.every(Boolean));
    assert.equal(events.acquire(sameBucket), null);
    const other = events.acquire(otherBucket);
    assert.ok(other);
    other();
  } finally {
    releases.forEach(release => release?.());
    console.warn = oldWarn;
  }
});

test('maintenance fanout uses one database listener, checks committed revisions, and cleans up', async () => {
  const listener = new EventEmitter();
  listener.release = () => {};
  const sql = [];
  listener.query = async query => { sql.push(query); return { rows: [] }; };
  let connects = 0, reads = 0;
  let status = publicStatus(1);
  const events = withMocks('../src/services/platformMaintenanceEvents.js', {
    '../config/db': { pool: { connect: async () => { connects++; return listener; } } },
    './platformMaintenanceService': { publicStatus: async () => { reads++; return status; } }
  });
  const first = [], second = [];
  const releaseFirst = events.acquire('one');
  const releaseSecond = events.acquire('two');
  const sameIp = Array.from({ length: 8 }, () => events.acquire('limited'));
  assert.ok(sameIp.every(Boolean));
  assert.equal(events.acquire('limited'), null);
  sameIp.forEach(release => release());
  const reopened = events.acquire('limited');
  assert.ok(reopened);
  reopened();
  const unsubFirst = events.subscribe(value => first.push(value));
  const unsubSecond = events.subscribe(value => second.push(value));
  await tick(); await tick();
  assert.equal(connects, 1);
  assert.deepEqual(sql, [`LISTEN ${events.CHANNEL}`]);
  status = publicStatus(2);
  listener.emit('notification', { channel: events.CHANNEL, payload: '2' });
  await tick();
  assert.deepEqual(first.at(-1), publicStatus(2));
  assert.deepEqual(second.at(-1), publicStatus(2));
  assert.equal(reads, 2);
  listener.emit('notification', { channel: events.CHANNEL, payload: '2' });
  await tick();
  assert.equal(reads, 2);
  unsubFirst(); unsubSecond(); releaseFirst(); releaseSecond();
  await tick();
  assert.equal(sql.at(-1), `UNLISTEN ${events.CHANNEL}`);
});

for (const disconnectDuringListen of [false, true]) {
  test(`connection errors during ${disconnectDuringListen ? 'late LISTEN cleanup' : 'UNLISTEN cleanup'} cannot crash the process`, async () => {
    const listen = deferred(), unlisten = deferred();
    const listener = new EventEmitter();
    const releases = [];
    listener.release = damaged => { releases.push(damaged); };
    listener.query = query => query.startsWith('UNLISTEN') ? unlisten.promise : listen.promise;
    const events = withMocks('../src/services/platformMaintenanceEvents.js', {
      '../config/db': { pool: { connect: async () => listener } },
      './platformMaintenanceService': { publicStatus: async () => publicStatus(1) }
    });
    const unsubscribe = events.subscribe(() => {});
    if (disconnectDuringListen) unsubscribe();
    listen.resolve();
    await tick(); await tick();
    if (!disconnectDuringListen) unsubscribe();
    assert.equal(listener.listenerCount('error'), 1, 'error handler stays attached until release');
    assert.doesNotThrow(() => listener.emit('error', new Error('connection ended during UNLISTEN')));
    unlisten.reject(new Error('UNLISTEN failed'));
    await tick(); await tick();
    assert.deepEqual(releases, [true]);
    assert.equal(listener.listenerCount('error'), 0);
  });
}

test('PostgreSQL sends maintenance changes after commit across connections, never after rollback',
  { skip: !process.env.MAINTENANCE_TEST_DATABASE_URL }, async () => {
  const databaseUrl = process.env.MAINTENANCE_TEST_DATABASE_URL;
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/getprio_test');
  const { Pool } = require('pg');
  const schema = `maintenance_stream_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 4 });
  const received = [];
  const read = async () => {
    const row = (await pool.query('SELECT revision,enabled,force_screen,message FROM platform_maintenance WHERE id=1')).rows[0];
    return { revision: String(row.revision), enabled: row.enabled, forceScreen: row.force_screen, message: row.message };
  };
  let unsubscribe;
  const until = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Timed out waiting for maintenance event');
  };
  try {
    await pool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE platform_maintenance(id INTEGER PRIMARY KEY,revision BIGINT NOT NULL,enabled BOOLEAN NOT NULL,force_screen BOOLEAN NOT NULL,message TEXT NOT NULL);
      INSERT INTO platform_maintenance VALUES(1,1,false,false,'');`);
    const events = withMocks('../src/services/platformMaintenanceEvents.js', {
      '../config/db': { pool },
      './platformMaintenanceService': { publicStatus: read }
    });
    unsubscribe = events.subscribe(value => received.push(value));
    await until(() => received.length === 1);
    assert.deepEqual(received[0], { revision: '1', enabled: false, forceScreen: false, message: '' });

    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query("UPDATE platform_maintenance SET revision=2,enabled=true,message='Planned work' WHERE id=1");
      await writer.query('SELECT pg_notify($1,$2)', [events.CHANNEL, '2']);
      await new Promise(resolve => setTimeout(resolve, 75));
      assert.equal(received.length, 1, 'uncommitted state must not be published');
      await writer.query('ROLLBACK');
      await new Promise(resolve => setTimeout(resolve, 75));
      assert.equal(received.length, 1, 'rolled back notification must not be published');
      await writer.query('BEGIN');
      await writer.query("UPDATE platform_maintenance SET revision=2,enabled=true,message='Planned work' WHERE id=1");
      await writer.query('SELECT pg_notify($1,$2)', [events.CHANNEL, '2']);
      await writer.query('COMMIT');
    } finally { writer.release(); }
    await until(() => received.length === 2);
    assert.deepEqual(received[1], { revision: '2', enabled: true, forceScreen: false, message: 'Planned work' });
  } finally {
    unsubscribe?.();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
});

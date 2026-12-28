const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");

function loadPublicRouter(stubs) {
  const routerPath = require.resolve("../src/routes/publicRoutes.js");
  const load = Module._load;
  try {
    Module._load = (...args) => {
      const [request, parent] = args;
      if (parent?.filename === routerPath && Object.prototype.hasOwnProperty.call(stubs, request)) {
        return stubs[request];
      }
      return load.apply(Module, args);
    };
    delete require.cache[routerPath];
    return require(routerPath);
  } finally {
    Module._load = load;
    delete require.cache[routerPath];
  }
}

function harness({ scoped = true, guest = false } = {}) {
  const state = {
    tenant: { _id: "tenant-1", slug: "demo", isActive: true,
      averageServiceMinutes: 10, autoPauseEnabled: false, autoPauseThreshold: 4 },
    location: { _id: "location-1", tenantId: "tenant-1", slug: "main", isActive: true,
      queueLifecycleMode: "legacy", queueBoardPublic: true },
    ticket: { _id: "ticket-1", tenantId: "tenant-1", locationId: "location-1",
      lookupCode: "OWN123", userId: guest ? null : "user-1" },
    tenantReads: 0, locationReads: 0, ticketReads: 0, revalidations: 0,
    snapshots: [], writes: [], ended: false, headersFlushed: false, onEvent: null,
    beforeSnapshot: null, afterFirstTenantRead: null, scopeError: null,
    currentTicketNumber: "P001", headers: new Map(),
    alternateLocation: null, boardLocationReads: [], beforeAttach: null
  };
  const router = loadPublicRouter({
    "../middleware/asyncHandler": handler => handler,
    "../middleware/auth": {
      maybeAuthenticate: (_req, _res, next) => next(),
      revalidateAuthenticatedUser: async req => {
        state.revalidations += 1;
        req.user = { _id: "user-1" };
      }
    },
    "../repositories/tenants": {
      findTenantBySlug: async () => {
        state.tenantReads += 1;
        if (state.scopeError) throw state.scopeError;
        const result = state.tenant.isActive ? { ...state.tenant } : null;
        if (state.tenantReads === 1 && state.afterFirstTenantRead) {
          state.afterFirstTenantRead(state);
        }
        return result;
      }
    },
    "../repositories/storeLocations": {
      findLocationByTenantAndSlug: async () => {
        state.locationReads += 1;
        return state.location ? { ...state.location } : null;
      },
      findPrimaryLocationByTenantId: async () => ({ ...state.location }),
      findLocationById: async locationId => {
        state.boardLocationReads.push(locationId);
        const location = [state.location, state.alternateLocation].find(item => item?._id === locationId);
        return location ? { ...location } : null;
      }
    },
    "../repositories/tickets": {
      findTicketByTenantAndLookupCode: async () => {
        state.ticketReads += 1;
        return state.ticket ? { ...state.ticket } : null;
      }
    },
    "../services/queueService": {
      getQueueSnapshot: async (tenant, { location, lookupCode }) => {
        if (state.beforeSnapshot) await state.beforeSnapshot();
        state.snapshots.push({ tenant: { ...tenant }, location: { ...location } });
        const snapshotLocation = lookupCode && state.alternateLocation?._id === state.ticket?.locationId
          ? state.alternateLocation
          : location;
        return {
          tenant: { averageServiceMinutes: tenant.averageServiceMinutes },
          location: { id: String(snapshotLocation._id) },
          queueIntake: { state: tenant.autoPauseEnabled ? "paused" : "open" },
          stats: { currentTicketNumber: state.currentTicketNumber },
          current: { id: "other-ticket", ticketNumber: state.currentTicketNumber, customerName: "Private customer", lookupCode: "OTHER" },
          focusTicket: { id: "ticket-1", estimatedWaitMinutes: tenant.averageServiceMinutes }
        };
      }
    },
    "../services/queueJourneyPublicProjection": { attach: async snapshot => {
      if (state.beforeAttach) await state.beforeAttach();
      return snapshot;
    } },
    "../services/queueEvents": { subscribe: (_slug, onEvent) => {
      state.onEvent = onEvent;
      return () => {};
    } }
  });
  const route = router.stack.find(layer => Array.isArray(layer.route?.path)
    && layer.route.path.includes("/tenant/:tenantSlug/stream"));
  const queueRoute = router.stack.find(layer => Array.isArray(layer.route?.path)
    && layer.route.path.includes("/tenant/:tenantSlug/queue"));
  const req = new EventEmitter();
  req.params = { tenantSlug: "demo", locationSlug: "main" };
  req.query = scoped ? { lookupCode: "OWN123" } : {};
  req.user = guest ? null : { _id: "user-1" };
  const res = new EventEmitter();
  res.setHeader = (name, value) => { state.headers.set(name, value); };
  res.json = value => { state.json = value; };
  res.flushHeaders = () => { state.headersFlushed = true; };
  res.write = value => { state.writes.push(value); };
  res.end = () => { if (!state.ended) { state.ended = true; res.emit("close"); } };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const snapshot = index => JSON.parse(state.writes[index].slice("data: ".length));
  return {
    state, handler: route.route.stack.at(-1).handle, queueHandler: queueRoute.route.stack.at(-1).handle,
    req, res, flush, snapshot
  };
}

test("initial ticket snapshot sees settings changed after route scope resolution", async () => {
  const h = harness();
  h.state.afterFirstTenantRead = state => {
    state.tenant.averageServiceMinutes = 40;
    state.tenant.autoPauseEnabled = true;
  };
  await h.handler(h.req, h.res);
  assert.equal(h.snapshot(0).focusTicket.estimatedWaitMinutes, 40);
  assert.equal(h.snapshot(0).queueIntake.state, "paused");
  h.res.emit("close");
});

test("ticket SSE reads current tenant and location settings on open and queue events", async () => {
  const h = harness();
  const originalSetInterval = global.setInterval;
  const intervals = [];
  global.setInterval = (callback, delay) => { intervals.push({ callback, delay }); return intervals.length; };
  try {
    await h.handler(h.req, h.res);
    assert.equal(h.snapshot(0).focusTicket.estimatedWaitMinutes, 10);
    assert.equal(h.state.tenantReads, 2); // scope resolution, then fresh initial snapshot
    assert.equal(h.state.locationReads, 2);
    h.state.tenant.averageServiceMinutes = 25;
    h.state.tenant.autoPauseEnabled = true;
    h.state.location.queueLifecycleMode = "shadow";
    h.state.onEvent();
    await h.flush();
    assert.equal(h.snapshot(1).focusTicket.estimatedWaitMinutes, 25);
    assert.equal(h.snapshot(1).queueIntake.state, "paused");
    assert.equal(h.state.snapshots[1].location.queueLifecycleMode, "shadow");
    assert.equal(h.state.tenantReads, 3);
    assert.equal(h.state.locationReads, 3);
    assert.equal(h.state.revalidations, 5);
    assert.ok(intervals.some(interval => interval.delay === 15000));
  } finally {
    global.setInterval = originalSetInterval;
    h.res.emit("close");
  }
});

test("15-second ticket recovery uses settings changed without a queue event", async () => {
  const h = harness({ guest: true });
  const originalSetInterval = global.setInterval;
  const intervals = [];
  global.setInterval = (callback, delay) => { intervals.push({ callback, delay }); return intervals.length; };
  try {
    await h.handler(h.req, h.res);
    h.state.tenant.averageServiceMinutes = 30;
    h.state.tenant.autoPauseEnabled = true;
    intervals.find(interval => interval.delay === 15000).callback();
    await h.flush();
    assert.equal(h.snapshot(1).focusTicket.estimatedWaitMinutes, 30);
    assert.equal(h.snapshot(1).queueIntake.state, "paused");
    assert.equal(h.state.revalidations, 0);
    assert.equal(h.state.ticketReads, 5);
  } finally {
    global.setInterval = originalSetInterval;
    h.res.emit("close");
  }
});

test("ticket SSE closes before sending from an inactive or replaced scope", async () => {
  for (const mutation of [
    state => { state.tenant.isActive = false; },
    state => { state.tenant._id = "tenant-2"; },
    state => { state.location.isActive = false; },
    state => { state.location._id = "location-2"; }
  ]) {
    const h = harness();
    await h.handler(h.req, h.res);
    mutation(h.state);
    h.state.onEvent();
    await h.flush();
    assert.equal(h.state.writes.length, 1);
    assert.equal(h.state.ended, true);
  }
});

test("a transient scope read error keeps the stream open for recovery", async () => {
  const h = harness();
  const originalError = console.error;
  const logged = [];
  console.error = error => { logged.push(error); };
  try {
    await h.handler(h.req, h.res);
    h.state.scopeError = Object.assign(new Error("Temporary database error"), { statusCode: 503 });
    h.state.onEvent();
    await h.flush();
    assert.equal(h.state.writes.length, 1);
    assert.equal(h.state.ended, false);
    assert.equal(logged.length, 1);
    h.state.scopeError = null;
    h.state.tenant.averageServiceMinutes = 20;
    h.state.onEvent();
    await h.flush();
    assert.equal(h.snapshot(1).focusTicket.estimatedWaitMinutes, 20);
  } finally {
    console.error = originalError;
    h.res.emit("close");
  }
});

test("public queue GET shows the current display number with fresh public consent", async () => {
  const h = harness({ scoped: false, guest: true });
  await h.queueHandler(h.req, h.res);
  assert.equal(h.state.headers.get("Cache-Control"), "no-store");
  assert.equal(h.state.json.stats.currentTicketNumber, "P001");
  assert.equal(h.state.json.current, null);
  assert.equal(h.state.json.focusTicket, null);
  assert.doesNotMatch(JSON.stringify(h.state.json), /OTHER|Private customer|other-ticket/);

  // Revocation during snapshot assembly takes effect before serialization.
  h.state.beforeSnapshot = () => { h.state.location.queueBoardPublic = false; };
  await h.queueHandler(h.req, h.res);
  assert.equal(h.state.json.stats.currentTicketNumber, null);

  h.state.json = undefined;
  h.state.beforeSnapshot = () => { h.state.location._id = "location-2"; };
  await assert.rejects(h.queueHandler(h.req, h.res), { statusCode: 404 });
  assert.equal(h.state.json, undefined);
});

test("owned ticket GET uses its actual public branch and preserves lookup authorization", async () => {
  const h = harness();
  h.state.alternateLocation = { ...h.state.location, _id: "location-2", slug: "west" };
  h.state.location.queueBoardPublic = false;
  h.state.ticket.locationId = "location-2";
  delete h.req.params.locationSlug;
  await h.queueHandler(h.req, h.res);
  assert.equal(h.state.json.location.id, "location-2");
  assert.equal(h.state.json.stats.currentTicketNumber, "P001");
  assert.equal(h.state.json.focusTicket.id, "ticket-1");
  assert.equal(h.state.json.current, null);
  assert.doesNotMatch(JSON.stringify(h.state.json), /OTHER|Private customer|other-ticket/);
  assert.deepEqual(h.state.boardLocationReads, ["location-2"]);

  h.req.params.locationSlug = "main";
  await h.queueHandler(h.req, h.res);
  assert.equal(h.state.json.stats.currentTicketNumber, null);
  assert.deepEqual(h.state.boardLocationReads, ["location-2"]);

  delete h.req.params.locationSlug;
  h.state.alternateLocation.queueBoardPublic = false;
  await h.queueHandler(h.req, h.res);
  assert.equal(h.state.json.stats.currentTicketNumber, null);
  h.state.alternateLocation.queueBoardPublic = true;
  h.state.currentTicketNumber = null;
  await h.queueHandler(h.req, h.res);
  assert.equal(h.state.json.stats.currentTicketNumber, null);

  h.state.json = undefined;
  h.req.user = { _id: "another-user" };
  await assert.rejects(h.queueHandler(h.req, h.res), { statusCode: 403 });
  assert.equal(h.state.json, undefined);
});

test("owned ticket SSE checks current public visibility after assembling the ticket", async () => {
  const h = harness();
  try {
    await h.handler(h.req, h.res);
    assert.equal(h.snapshot(0).stats.currentTicketNumber, "P001");
    assert.equal(h.snapshot(0).focusTicket.id, "ticket-1");
    assert.equal(h.snapshot(0).current, null);
    assert.doesNotMatch(JSON.stringify(h.snapshot(0)), /OTHER|Private customer|other-ticket/);

    h.state.currentTicketNumber = "P002";
    h.state.beforeAttach = () => { h.state.location.queueBoardPublic = false; };
    h.state.onEvent();
    await h.flush();
    assert.equal(h.snapshot(1).stats.currentTicketNumber, null);

    h.state.beforeAttach = null;
    h.state.location.queueBoardPublic = true;
    h.state.onEvent();
    await h.flush();
    assert.equal(h.snapshot(2).stats.currentTicketNumber, "P002");
  } finally {
    h.res.emit("close");
  }
});

test("unscoped public SSE publishes display numbers and refreshes public-board consent", async () => {
  const h = harness({ scoped: false, guest: true });
  try {
    await h.handler(h.req, h.res);
    assert.equal(h.snapshot(0).stats.currentTicketNumber, "P001");
    assert.equal(h.snapshot(0).current, null);
    assert.deepEqual(h.snapshot(0).calledTickets, []);
    assert.equal(h.state.ticketReads, 0);
    assert.equal(h.state.revalidations, 0);

    h.state.currentTicketNumber = "P002";
    h.state.onEvent();
    await h.flush();
    assert.equal(h.snapshot(1).stats.currentTicketNumber, "P002");

    h.state.location.queueBoardPublic = false;
    h.state.onEvent();
    await h.flush();
    assert.equal(h.snapshot(2).stats.currentTicketNumber, null);

    h.state.location.queueBoardPublic = true;
    h.state.currentTicketNumber = null;
    h.state.onEvent();
    await h.flush();
    assert.equal(h.snapshot(3).stats.currentTicketNumber, null);

    h.state.location._id = "location-2";
    h.state.currentTicketNumber = "P003";
    h.state.onEvent();
    await h.flush();
    assert.equal(h.state.writes.length, 4);
    assert.equal(h.state.ended, true);
  } finally {
    h.res.emit("close");
  }
});

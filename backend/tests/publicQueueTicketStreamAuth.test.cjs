const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");

function requireWithMocks(targetPath, mocks) {
  const target = require.resolve(targetPath);
  const originals = new Map();
  try {
    for (const [relativePath, exports] of Object.entries(mocks)) {
      const dependency = require.resolve(path.resolve(path.dirname(target), relativePath));
      originals.set(dependency, require.cache[dependency]);
      require.cache[dependency] = { id: dependency, filename: dependency, loaded: true, exports };
    }
    delete require.cache[target];
    return require(target);
  } finally {
    delete require.cache[target];
    for (const [dependency, original] of originals) {
      if (original) require.cache[dependency] = original;
      else delete require.cache[dependency];
    }
  }
}

function denied(statusCode) {
  return Object.assign(new Error("Access ended."), { statusCode });
}

function harness({ authenticated = true, ownerId = authenticated ? "user-1" : null,
  ticketTenantId = "tenant-1", ticketLocationId = "location-1" } = {}) {
  const state = {
    sessionStatus: "active",
    ticket: { _id: "ticket-1", tenantId: ticketTenantId, locationId: ticketLocationId,
      lookupCode: "OWN123", userId: ownerId },
    writes: [], reads: 0, revalidations: 0, unsubscribes: 0, ended: false,
    headersFlushed: false, onEvent: null, snapshotError: null,
    beforeTicketRead: null, beforeAttach: null, revalidatedUserId: "user-1"
  };
  const router = requireWithMocks("../src/routes/publicRoutes.js", {
    "../middleware/asyncHandler": handler => handler,
    "../middleware/auth": {
      maybeAuthenticate: (_req, _res, next) => next(),
      revalidateAuthenticatedUser: async (req) => {
        state.revalidations += 1;
        if (state.sessionStatus !== "active") throw denied(401);
        req.user = { _id: state.revalidatedUserId };
      }
    },
    "../repositories/tenants": { findTenantBySlug: async () => ({ _id: "tenant-1", slug: "demo" }) },
    "../repositories/storeLocations": {
      findLocationByTenantAndSlug: async () => ({ _id: "location-1", slug: "main", isActive: true }),
      findPrimaryLocationByTenantId: async () => ({ _id: "location-1", slug: "main", isActive: true })
    },
    "../repositories/tickets": {
      findTicketByTenantAndLookupCode: async (tenantId, lookupCode) => {
        state.reads += 1;
        if (state.beforeTicketRead) await state.beforeTicketRead();
        return String(state.ticket?.tenantId) === String(tenantId)
          && lookupCode === state.ticket?.lookupCode ? { ...state.ticket } : null;
      }
    },
    "../services/queueService": {
      getQueueSnapshot: async () => {
        if (state.snapshotError) throw state.snapshotError;
        return { focusTicket: { id: "ticket-1", customerName: "PRIVATE CUSTOMER" } };
      }
    },
    "../services/queueJourneyPublicProjection": { attach: async (snapshot) => {
      if (state.beforeAttach) await state.beforeAttach();
      return snapshot;
    } },
    "../services/queueEvents": {
      subscribe: (_slug, onEvent) => {
        state.onEvent = onEvent;
        return () => { state.unsubscribes += 1; };
      }
    }
  });
  const route = router.stack.find(layer => Array.isArray(layer.route?.path)
    && layer.route.path.includes("/tenant/:tenantSlug/stream"));
  assert.ok(route, "public queue stream route is registered");
  const handler = route.route.stack.at(-1).handle;
  const req = new EventEmitter();
  req.params = { tenantSlug: "demo", locationSlug: "main" };
  req.query = { lookupCode: "OWN123" };
  req.user = authenticated ? { _id: "user-1" } : null;
  const res = new EventEmitter();
  res.setHeader = () => {};
  res.flushHeaders = () => { state.headersFlushed = true; };
  res.write = value => { state.writes.push(value); };
  res.end = () => { if (!state.ended) { state.ended = true; res.emit("close"); } };
  const fireEvent = async () => {
    assert.ok(state.onEvent, "stream subscribed");
    state.onEvent();
    await new Promise(resolve => setImmediate(resolve));
  };
  return { state, req, res, handler, fireEvent };
}

test("valid linked ticket stream revalidates session and ticket on every snapshot", async () => {
  const h = harness();
  await h.handler(h.req, h.res);
  assert.equal(h.state.writes.length, 1);
  assert.match(h.state.writes[0], /PRIVATE CUSTOMER/);
  await h.fireEvent();
  assert.equal(h.state.writes.length, 2);
  assert.ok(h.state.revalidations >= 3);
  assert.ok(h.state.reads >= 3);
  h.res.emit("close");
  assert.equal(h.state.unsubscribes, 1);
});

for (const sessionStatus of ["expired", "revoked"]) {
  test(`${sessionStatus} session closes linked ticket stream before another private update`, async () => {
    const h = harness();
    await h.handler(h.req, h.res);
    h.state.sessionStatus = sessionStatus;
    await h.fireEvent();
    assert.equal(h.state.writes.length, 1);
    assert.equal(h.state.ended, true);
    assert.equal(h.state.unsubscribes, 1);
  });
}

test("ownership change closes an authenticated stream before private update", async () => {
  const h = harness();
  await h.handler(h.req, h.res);
  h.state.ticket.userId = "user-2";
  await h.fireEvent();
  assert.equal(h.state.writes.length, 1);
  assert.equal(h.state.ended, true);
  assert.equal(h.state.unsubscribes, 1);
});

test("refreshed identity is checked again before a private snapshot", async () => {
  const h = harness();
  await h.handler(h.req, h.res);
  h.state.revalidatedUserId = "user-2";
  await h.fireEvent();
  assert.equal(h.state.writes.length, 1);
  assert.equal(h.state.ended, true);
});

test("guest ticket becoming account-owned closes its original guest stream", async () => {
  const h = harness({ authenticated: false });
  await h.handler(h.req, h.res);
  assert.equal(h.state.writes.length, 1);
  h.state.ticket.userId = "user-1";
  await h.fireEvent();
  assert.equal(h.state.writes.length, 1);
  assert.equal(h.state.ended, true);
});

test("cross-tenant or cross-location ticket is rejected before stream headers", async () => {
  for (const options of [{ ticketTenantId: "tenant-2" }, { ticketLocationId: "location-2" }]) {
    const h = harness(options);
    await assert.rejects(h.handler(h.req, h.res), { statusCode: 404 });
    assert.equal(h.state.writes.length, 0);
    assert.equal(h.state.headersFlushed, false);
  }
});

test("15-second recovery revalidates access when a queue notification is lost", async () => {
  const intervals = [];
  const originalSetInterval = global.setInterval;
  global.setInterval = (callback, delay) => {
    intervals.push({ callback, delay });
    return intervals.length;
  };
  try {
    const h = harness();
    await h.handler(h.req, h.res);
    const recovery = intervals.find(interval => interval.delay === 15000);
    assert.ok(recovery);
    h.state.sessionStatus = "revoked";
    recovery.callback();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.state.writes.length, 1);
    assert.equal(h.state.ended, true);
    assert.equal(h.state.unsubscribes, 1);
  } finally {
    global.setInterval = originalSetInterval;
  }
});

test("an in-flight snapshot cannot write after the client closes", async () => {
  const h = harness();
  await h.handler(h.req, h.res);
  let releaseRead;
  h.state.beforeTicketRead = () => new Promise(resolve => { releaseRead = resolve; });
  h.state.onEvent();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof releaseRead, "function");
  h.res.emit("close");
  releaseRead();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.writes.length, 1);
  assert.equal(h.state.unsubscribes, 1);
});

test("session revoked while a journey is attaching cannot receive that payload", async () => {
  const h = harness();
  await h.handler(h.req, h.res);
  let releaseAttach;
  h.state.beforeAttach = () => new Promise(resolve => { releaseAttach = resolve; });
  h.state.onEvent();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof releaseAttach, "function");
  h.state.sessionStatus = "revoked";
  releaseAttach();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.writes.length, 1);
  assert.equal(h.state.ended, true);
});

test("unscoped public queue stream keeps its aggregate snapshot path", async () => {
  const h = harness({ authenticated: false });
  h.req.query = {};
  await h.handler(h.req, h.res);
  assert.equal(h.state.writes.length, 1);
  assert.equal(h.state.reads, 0);
  assert.equal(h.state.revalidations, 0);
  h.res.emit("close");
});

for (const lookupCode of ["", "OWN123"]) {
  test(`${lookupCode ? "scoped" : "unscoped"} transient snapshot failure retains stream for recovery`, async () => {
    const h = harness({ authenticated: Boolean(lookupCode) });
    h.req.query = lookupCode ? { lookupCode } : {};
    const originalError = console.error;
    const originalSetInterval = global.setInterval;
    const intervals = [];
    const errors = [];
    console.error = error => { errors.push(error); };
    global.setInterval = (callback, delay) => {
      intervals.push({ callback, delay });
      return intervals.length;
    };
    try {
      await h.handler(h.req, h.res);
      h.state.snapshotError = Object.assign(new Error("Temporary database read failure"), { statusCode: 503 });
      await h.fireEvent();
      assert.equal(h.state.writes.length, 1);
      assert.equal(h.state.ended, false);
      assert.equal(h.state.unsubscribes, 0);
      assert.equal(errors.length, 1);
      h.state.snapshotError = null;
      intervals.find(interval => interval.delay === 15000).callback();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(h.state.writes.length, 2);
      assert.equal(h.state.ended, false);
    } finally {
      console.error = originalError;
      global.setInterval = originalSetInterval;
      h.res.emit("close");
    }
  });
}

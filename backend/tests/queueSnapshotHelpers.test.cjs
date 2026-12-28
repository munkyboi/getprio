const test = require("node:test");
const assert = require("node:assert/strict");

process.env.APP_BASE_URL = "https://getprio.online/";
process.env.VENDOR_APP_URL = "https://getprio.online/";
require("tsx/cjs");

const queueSnapshotHelpers = require("../src/services/queueSnapshotHelpers");
const snapshotTickets = require("../src/repositories/tickets");
snapshotTickets.listCalledTickets = async (...args) => {
  const current = await snapshotTickets.findCurrentCalledTicket(...args);
  return current ? [current] : [];
};
snapshotTickets.countReadyWaitingTickets = async () => 0;
require("../src/repositories/serviceCounters").listCountersByLocationId = async () => [];

test("queue snapshot helpers resolve primary locations when none are specified", async () => {
  const originalRepo = require("../src/repositories/storeLocations");
  const originalTickets = require("../src/repositories/tickets");
  const originalClosures = require("../src/repositories/queueDayClosures");
  const originalPauses = require("../src/repositories/queueDayPauses");
  const originalTheme = require("../src/repositories/publicBoardThemes");
  const originalQueueFeeService = require("../src/services/queueFeeService");
  const originalHours = require("../src/services/storeHoursService");

  let primaryCalls = 0;
  let lookupCalls = 0;

  originalRepo.findPrimaryLocationByTenantId = async () => {
    primaryCalls += 1;
    return { queueBoardId: "063b7899-ffbe-482c-9564-91a5a6c79be0", _id: 1, tenantId: 10, slug: "main", timezone: "Asia/Manila", isPrimary: true, isActive: true };
  };
  originalRepo.findLocationByTenantAndSlug = async () => null;
  originalRepo.findLocationById = async () => null;
  originalRepo.listHoursByLocationId = async () => [];
  originalTickets.findTicketByTenantAndLookupCode = async () => {
    lookupCalls += 1;
    return null;
  };
  originalTickets.findCurrentCalledTicket = async () => ({ _id: 42, joinChannel: "vendor", customerConfirmedAt: null });
  originalTickets.listWaitingTickets = async () => [];
  originalTickets.listPendingCarryOverTickets = async () => [];
  originalTickets.listSkippedTickets = async () => [];
  originalTickets.listHistoryTickets = async () => [];
  originalTickets.countServedToday = async () => 0;
  originalClosures.findActiveClosure = async () => null;
  originalPauses.findActivePause = async () => null;
  originalTheme.getResolvedTheme = async () => null;
  originalQueueFeeService.getQueueFeeForTenant = async () => ({ amount: 0 });
  originalQueueFeeService.getActiveTenantSubscription = async () => null;
  originalHours.getOpenStatus = async () => ({ isOpen: true, timezone: "Asia/Manila", summary: "Open", today: null, nextOpenAt: null });

  const result = await queueSnapshotHelpers.buildQueueSnapshot(
    { _id: 10, name: "Tenant", slug: "tenant", averageServiceMinutes: 10 },
    {},
    async () => ({ emailsSentThisPeriod: 0 })
  );

  assert.equal(result.tenant.monitorUrl, "https://getprio.online/queue-board/063b7899-ffbe-482c-9564-91a5a6c79be0");
  assert.equal(result.location.monitorUrl, result.tenant.monitorUrl);
  assert.equal(primaryCalls, 1);
  assert.equal(lookupCalls, 0);
  assert.equal(result.location.slug, "main");
  assert.equal(result.current.joinChannel, "vendor");
  assert.equal(result.current.customerConfirmedAt, null);
  assert.equal(result.emailQuotaPolicy, "unmetered");
});

test("queue snapshot helpers prefer a ticket location when lookup code resolves", async (t) => {
  const storeLocations = require("../src/repositories/storeLocations");
  const tickets = require("../src/repositories/tickets");
  const closures = require("../src/repositories/queueDayClosures");
  const pauses = require("../src/repositories/queueDayPauses");
  const theme = require("../src/repositories/publicBoardThemes");
  const queueFeeService = require("../src/services/queueFeeService");
  const hours = require("../src/services/storeHoursService");

  storeLocations.findPrimaryLocationByTenantId = async () => ({
    _id: 1,
    tenantId: 10,
    slug: "main",
    timezone: "Asia/Manila",
    isPrimary: true,
    isActive: true
  });
  storeLocations.findLocationByTenantAndSlug = async () => null;
  storeLocations.findLocationById = async (id) =>
    id === 2
      ? { _id: 2, tenantId: 10, slug: "branch", timezone: "Asia/Manila", isPrimary: false, isActive: true }
      : null;
  storeLocations.listHoursByLocationId = async () => [];
  const lookupTicket = {
    _id: 99,
    userId: "1",
    tenantId: 10,
    locationId: 2,
    dateKey: "20260630",
    lookupCode: "ABC123",
    ticketNumber: "Q001",
    customerName: "Jane",
    status: "waiting",
    customerConfirmedAt: new Date("2026-06-30T00:05:00Z"),
    serviceStartedAt: new Date("2026-06-30T00:06:00Z"),
    serviceEndedAt: new Date("2026-06-30T00:16:00Z"),
    serviceOutcome: "interrupted",
    servicePriorityBand: "carry_over",
    linkedBookingReference: "BK-123",
    linkedBookingEstimation: { id: "9007199254740993", reference: "BK-123" },
    carryOverCount: 1,
    createdAt: new Date("2026-06-30T00:00:00Z")
  };
  tickets.findTicketByTenantAndLookupCode = async () => lookupTicket;
  tickets.findCurrentCalledTicket = async () => null;
  tickets.listWaitingTickets = async () => [];
  tickets.listPendingCarryOverTickets = async () => [];
  tickets.listSkippedTickets = async () => [];
  tickets.listHistoryTickets = async () => [];
  tickets.countServedToday = async () => 0;
  closures.findActiveClosure = async () => null;
  pauses.findActivePause = async () => null;
  theme.getResolvedTheme = async () => null;
  queueFeeService.getQueueFeeForTenant = async () => ({ amount: 0 });
  queueFeeService.getActiveTenantSubscription = async () => null;
  hours.getOpenStatus = async () => ({ isOpen: true, timezone: "Asia/Manila", summary: "Open", today: null, nextOpenAt: null });

  const result = await queueSnapshotHelpers.buildQueueSnapshot(
    { _id: 10, name: "Tenant", slug: "tenant", averageServiceMinutes: 10 },
    { lookupCode: "abc123" },
    async () => ({ emailsSentThisPeriod: 0 })
  );

  assert.equal(result.location.slug, "branch");
  assert.equal(result.focusTicket.lookupCode, "ABC123");
  assert.equal(result.focusTicket.barcodeRotationRequired, true);
  assert.equal(result.focusTicket.position, null);
  assert.equal(result.focusTicket.serviceStartedAt.toISOString(), "2026-06-30T00:06:00.000Z");
  assert.equal(result.focusTicket.serviceEndedAt.toISOString(), "2026-06-30T00:16:00.000Z");
  assert.equal(Object.hasOwn(result.focusTicket, "servedAt"), false);
  assert.equal(result.focusTicket.serviceOutcome, "interrupted");
  assert.equal(result.focusTicket.isCarriedOver, true);
  assert.equal(result.focusTicket.carryOverCount, 1);
  assert.equal(result.focusTicket.servicePriorityBand, "carry_over");
  assert.equal(result.focusTicket.customerConfirmedAt.toISOString(), "2026-06-30T00:05:00.000Z");
  assert.equal(result.focusTicket.linkedBookingReference, "BK-123");
  assert.equal(result.focusTicket.linkedBookingId, "9007199254740993");
  assert.equal(result.current?.linkedBookingId, undefined);
  assert.equal(result.nextUp?.[0]?.linkedBookingId, undefined);

  tickets.findTicketByTenantAndLookupCode = async () => ({
    ...lookupTicket,
    status: "served",
    servedAt: new Date("2026-06-30T00:16:00Z"),
    serviceStartedAt: null,
    serviceEndedAt: null,
    serviceOutcome: null,
  });
  const servedResult = await queueSnapshotHelpers.buildQueueSnapshot(
    { _id: 10, name: "Tenant", slug: "tenant", averageServiceMinutes: 10 },
    { lookupCode: "abc123" },
    async () => ({ emailsSentThisPeriod: 0 })
  );
  assert.equal(servedResult.focusTicket.servedAt.toISOString(), "2026-06-30T00:16:00.000Z");
  assert.equal(servedResult.focusTicket.serviceStartedAt, null);
  assert.equal(servedResult.focusTicket.serviceEndedAt, null);

  await t.test("only a Called focus ticket gets its matched location counter name", async (t) => {
    const counters = require("../src/repositories/serviceCounters");
    const { boardSnapshot, discoverySnapshot, trackingSnapshot } = require("../src/services/queueBoardProjection");
    const frontDesk = { _id: "17", tenantId: "10", locationId: "2", isActive: true, name: "  Front Desk  " };
    const readCounters = t.mock.method(counters, "listCountersByLocationId", async (locationId) => {
      assert.equal(locationId, 2);
      return [
        { ...frontDesk, locationId: "1", name: "Other Branch" },
        { ...frontDesk, tenantId: "22", name: "Other Business" },
        frontDesk,
        { ...frontDesk, _id: "18", isActive: false, name: "Inactive Counter" },
        { ...frontDesk, _id: "19", name: "  " },
      ];
    });
    const calledTicket = {
      ...lookupTicket, status: "called", customerConfirmedAt: null, serviceStartedAt: null,
      serviceEndedAt: null, serviceOutcome: null,
    };
    let currentTicket;
    t.mock.method(tickets, "findTicketByTenantAndLookupCode", async () => currentTicket);
    const cases = [
      [{ serviceCounterId: 17 }, "Front Desk"],
      [{ serviceCounterId: "23" }, undefined],
      [{ serviceCounterId: "18" }, undefined],
      [{ serviceCounterId: "19" }, undefined],
      [{ serviceCounterId: "invalid" }, undefined],
      [{ serviceCounterId: null }, undefined],
      [{ serviceCounterId: 17, customerConfirmedAt: new Date() }, undefined],
      [{ serviceCounterId: 17, serviceStartedAt: new Date() }, undefined],
      [{ serviceCounterId: 17, status: "served" }, undefined],
    ];
    for (const [fields, expected] of cases) {
      currentTicket = { ...calledTicket, ...fields };
      const snapshot = await queueSnapshotHelpers.buildQueueSnapshot(
        { _id: 10, name: "Tenant", slug: "tenant", averageServiceMinutes: 10 },
        { lookupCode: "abc123" },
        async () => ({ emailsSentThisPeriod: 0 })
      );
      const focus = trackingSnapshot(snapshot).focusTicket;
      assert.equal(focus.serviceCounterName, expected);
      assert.equal(Object.hasOwn(focus, "serviceCounterId"), false);
      assert.equal(discoverySnapshot(snapshot).focusTicket, null);
      assert.equal(boardSnapshot(snapshot).focusTicket, null);
    }
    assert.equal(readCounters.mock.callCount(), cases.length);
  });
});

test("queue snapshot overflow includes tickets saved for future carry-over", async () => {
  const storeLocations = require("../src/repositories/storeLocations");
  const tickets = require("../src/repositories/tickets");
  const closures = require("../src/repositories/queueDayClosures");
  const pauses = require("../src/repositories/queueDayPauses");
  const theme = require("../src/repositories/publicBoardThemes");
  const queueFeeService = require("../src/services/queueFeeService");
  const hours = require("../src/services/storeHoursService");

  storeLocations.findPrimaryLocationByTenantId = async () => ({
    _id: 1,
    tenantId: 10,
    slug: "main",
    timezone: "Asia/Manila",
    isPrimary: true,
    isActive: true
  });
  storeLocations.findLocationByTenantAndSlug = async () => null;
  storeLocations.findLocationById = async () => null;
  storeLocations.listHoursByLocationId = async () => [];
  tickets.findTicketByTenantAndLookupCode = async () => null;
  tickets.findCurrentCalledTicket = async () => null;
  tickets.listWaitingTickets = async (_tenantId, options = {}) => options.onlyCarriedOver ? [{
    _id: 10,
    tenantId: 10,
    locationId: 1,
    ticketNumber: "VD003",
    customerName: "Activated Customer",
    status: "waiting",
    carriedOverAt: new Date("2026-08-01T01:00:00.000Z"),
    carryOverCount: 1,
    servicePriorityBand: "carry_over",
    createdAt: new Date("2026-07-31T10:00:00.000Z")
  }] : [];
  tickets.listPendingCarryOverTickets = async () => [{
    _id: 9,
    tenantId: 10,
    locationId: 1,
    lookupCode: "3912FF7E",
    ticketNumber: "VD002",
    customerName: "Alex Boyer",
    status: "pending_carry_over",
    carryOverExpiresAt: new Date("2026-08-07T17:00:06.389Z"),
    createdAt: new Date("2026-07-31T09:51:13.885Z")
  }];
  tickets.listSkippedTickets = async () => [];
  tickets.listHistoryTickets = async () => [];
  tickets.countServedToday = async () => 0;
  closures.findActiveClosure = async () => null;
  pauses.findActivePause = async () => null;
  theme.getResolvedTheme = async () => null;
  queueFeeService.getQueueFeeForTenant = async () => ({ amount: 0 });
  queueFeeService.getActiveTenantSubscription = async () => null;
  hours.getOpenStatus = async () => ({ isOpen: false, timezone: "Asia/Manila", summary: "Closed", today: null, nextOpenAt: null });

  const result = await queueSnapshotHelpers.buildQueueSnapshot(
    { _id: 10, name: "Tenant", slug: "tenant", averageServiceMinutes: 10 },
    {},
    async () => ({ emailsSentThisPeriod: 0 })
  );

  assert.equal(result.overflow.length, 2);
  assert.equal(result.overflow[0].lookupCode, undefined);
  assert.equal(result.overflow[0].ticketNumber, "VD002");
  assert.equal(result.overflow[0].status, "pending_carry_over");
  assert.equal(result.overflow[0].isCarriedOver, false);
  assert.equal(result.overflow[0].position, null);
  assert.equal(result.overflow[0].carryOverExpiresAt.toISOString(), "2026-08-07T17:00:06.389Z");
  assert.equal(result.overflow[1].ticketNumber, "VD003");
  assert.equal(result.overflow[1].status, "waiting");
  assert.equal(result.overflow[1].isCarriedOver, true);
  assert.equal(result.overflow[1].position, 1);
});

test("wait-time prediction features use the lookup ticket Queue Day", async (t) => {
  const storeLocations = require("../src/repositories/storeLocations");
  const tickets = require("../src/repositories/tickets");
  const closures = require("../src/repositories/queueDayClosures");
  const pauses = require("../src/repositories/queueDayPauses");
  const themes = require("../src/repositories/publicBoardThemes");
  const queueFeeService = require("../src/services/queueFeeService");
  const hours = require("../src/services/storeHoursService");
  const waitTimePredictor = require("../src/services/waitTimePredictor");
  const originalPredictWaitTime = waitTimePredictor.predictWaitTime;
  const originalSnapshotHelpers = require.cache[
    require.resolve("../src/services/queueSnapshotHelpers")
  ];
  const predictions = [];
  const observedAt = new Date("2026-09-29T10:00:00Z");
  waitTimePredictor.predictWaitTime = (input) => {
    const prediction = originalPredictWaitTime({ ...input, observedAt });
    predictions.push(prediction);
    return prediction;
  };
  delete require.cache[require.resolve("../src/services/queueSnapshotHelpers")];
  const snapshotHelpersWithPredictorSpy = require("../src/services/queueSnapshotHelpers");
  const location = {
    _id: 4,
    tenantId: 10,
    slug: "main",
    timezone: "Asia/Manila",
    isPrimary: true,
    isActive: true
  };
  const lookupTicket = {
    _id: 102,
    tenantId: 10,
    locationId: 4,
    dateKey: "20260928",
    lookupCode: "LOOKUP102",
    ticketNumber: "Q102",
    customerName: "Test Customer",
    status: "waiting",
    servicePriorityBand: "normal",
    linkedBookingEstimation: {
      scheduledStartAt: "2026-09-28T09:00:00Z",
      scheduledEndAt: "2026-09-28T09:25:00Z"
    },
    createdAt: new Date("2026-09-28T09:00:00.000Z")
  };

  storeLocations.findPrimaryLocationByTenantId = async () => location;
  storeLocations.findLocationByTenantAndSlug = async () => null;
  storeLocations.findLocationById = async () => null;
  storeLocations.listHoursByLocationId = async () => [];
  tickets.findTicketByTenantAndLookupCode = async () => lookupTicket;
  tickets.findCurrentCalledTicket = async (_tenantId, options = {}) => ({
    _id: options.dateKey === lookupTicket.dateKey ? 50 : 60,
    calledAt: options.dateKey === lookupTicket.dateKey ? "2026-09-29T09:52:00Z" : "2026-09-29T09:59:30Z",
    serviceStartedAt: options.dateKey === lookupTicket.dateKey ? "2026-09-29T09:55:00Z" : null
  });
  tickets.listCalledTickets = async () => [
    { _id: 60, ticketNumber: "Q060", serviceCounterId: "1", status: "called", dateKey: "20260928" },
    { _id: 61, ticketNumber: "Q061", serviceCounterId: "2", status: "called", dateKey: "20260929" }
  ];
  tickets.countReadyWaitingTickets = async () => 1;
  require("../src/repositories/serviceCounters").listCountersByLocationId = async () => [
    { _id: "1", slug: "one", name: "One", isActive: true },
    { _id: "2", slug: "two", name: "Two", isActive: true },
    { _id: "3", slug: "three", name: "Three", isActive: true }
  ];
  tickets.listWaitingTickets = async (_tenantId, options = {}) => {
    if (options.onlyCarriedOver) return [];
    if (options.dateKey === lookupTicket.dateKey) {
      return [{ _id: 101 }, lookupTicket];
    }
    return [{ _id: 201 }];
  };
  tickets.listPendingCarryOverTickets = async () => [];
  tickets.listSkippedTickets = async () => [];
  tickets.listHistoryTickets = async () => [];
  tickets.countServedToday = async () => 0;
  closures.findActiveClosure = async () => null;
  pauses.findActivePause = async (_tenantId, _locationId, queueDateKey) =>
    queueDateKey === lookupTicket.dateKey ? { _id: 91 } : null;
  themes.getResolvedTheme = async () => null;
  queueFeeService.getQueueFeeForTenant = async () => ({ amount: 0 });
  queueFeeService.getActiveTenantSubscription = async () => null;
  hours.getOpenStatus = async () => ({
    isOpen: true,
    timezone: "Asia/Manila",
    summary: "Open",
    today: null,
    nextOpenAt: null
  });
  t.after(() => {
    waitTimePredictor.predictWaitTime = originalPredictWaitTime;
    delete require.cache[require.resolve("../src/services/queueSnapshotHelpers")];
    require.cache[require.resolve("../src/services/queueSnapshotHelpers")] = originalSnapshotHelpers;
  });

  const result = await snapshotHelpersWithPredictorSpy.buildQueueSnapshot(
    { _id: 10, name: "Tenant", slug: "tenant", averageServiceMinutes: 10 },
    { lookupCode: lookupTicket.lookupCode, queueDateKey: "20260929" },
    async () => ({ emailsSentThisPeriod: 0 })
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(result.focusTicket.id, "102");
  assert.equal(result.current.id, "60");
  assert.equal(result.stats.currentTicketNumber, "Q060");
  assert.deepEqual(result.calledTickets.map(ticket => ticket.id), ["60", "61"]);
  assert.equal(result.counterDispatch[0].canCallNext, false);
  assert.equal(result.counterDispatch[1].currentTicketId, "61");
  assert.equal(result.counterDispatch[2].canCallNext, true);
  assert.equal(result.readyWaitingCount, 1);
  assert.equal(result.focusTicket.position, 2);
  assert.equal(result.focusTicket.estimatedWaitMinutes, 15);
  assert.equal(result.focusTicket.estimatedServiceMinutes, 25);
  assert.equal(result.stats.estimatedWaitMinutes, 10);
  assert.equal(predictions[0].estimatedWaitMinutes, 20);
  assert.equal(predictions[0].predictorVersion, "baseline-v1");
  assert.equal(predictions[0].observedAt, observedAt);
  assert.equal(predictions[0].features.waitingCount, 2);
  assert.equal(predictions[0].features.position, 2);
  assert.equal(predictions[0].features.queuePaused, true);
  assert.equal(predictions[0].features.currentTicketElapsedMinutes, 8);
  // Dispatch-only exclusion does not remove started work from the full snapshot.
  const calledRows=[
    { _id:60,ticketNumber:'Q060',serviceCounterId:'1',status:'called',dateKey:'20260928' },
    { _id:61,ticketNumber:'Q061',serviceCounterId:'2',status:'called',dateKey:'20260929',serviceStartedAt:new Date('2026-09-29T01:00:00Z') }
  ];
  const reads=[];
  tickets.listCalledTickets=async(_tenantId,options)=>{reads.push(options);return options.excludeAllocatedService?calledRows.slice(0,1):calledRows;};
  const startedSnapshot=await snapshotHelpersWithPredictorSpy.buildQueueSnapshot(
    {_id:10,name:'Tenant',slug:'tenant',averageServiceMinutes:10},
    {lookupCode:lookupTicket.lookupCode,queueDateKey:'20260929'},
    async()=>({emailsSentThisPeriod:0})
  );
  assert.deepEqual(startedSnapshot.calledTickets.map(ticket=>ticket.id),['60','61']);
  assert.equal(startedSnapshot.counterDispatch[0].blockReason,'COUNTER_OCCUPIED');
  assert.equal(startedSnapshot.counterDispatch[1].currentTicketId,null);
  assert.equal(startedSnapshot.counterDispatch[1].canCallNext,true);
  assert.equal(reads[0].excludeAllocatedService,undefined);
  assert.equal(reads[1].excludeAllocatedService,true);
  assert.equal(reads[1].locationId,location._id);

  t.mock.method(require("../src/config/db").pool, "query", async () => ({ rows: [] }));
  for (const queueType of ["resource", "workflow"]) {
    const otherSnapshot = await snapshotHelpersWithPredictorSpy.buildQueueSnapshot(
      { _id: 10, name: "Tenant", slug: "tenant", averageServiceMinutes: 10 },
      { location: { ...location, queueType }, lookupCode: lookupTicket.lookupCode, queueDateKey: "20260929" },
      async () => ({ emailsSentThisPeriod: 0 })
    );
    assert.equal(otherSnapshot.focusTicket.estimatedWaitMinutes, 20);
    assert.equal(Object.hasOwn(otherSnapshot.focusTicket, "estimatedServiceMinutes"), false);
  }
});

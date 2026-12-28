const test = require("node:test");
const assert = require("node:assert/strict");
const { boardSnapshot, discoverySnapshot, trackingSnapshot, ownedTicketTrackingSnapshot, queueMetadata } = require("../src/services/queueBoardProjection");
const snapshot = { emailQuotaPolicy: "unmetered", tenant: { id: "tenant-1", name: "Vendor", monitorUrl: "private-board-url" }, location: { id: "location-1", name: "Location", monitorUrl: "private-board-url" },
  stats: { waitingCount: 3, currentTicketNumber: "P001" }, current: { id: "1", ticketNumber: "P001", customerName: "Other Customer", lookupCode: "SECRET" },
  calledTickets: [{ id: "1", ticketNumber: "P001", customerPhone: "private", serviceCounterId: "2" }],
  nextUp: [{ id: "3", ticketNumber: "P002", customerDisplayName: "Private", customerEmail: "private", lookupCode: "OTHER" }],
  counterDispatch: [{ counterName: "Desk", serviceCounterId: "2", currentTicketId: "1", canCallNext: false }],
  unfinishedServiceTiming: [{ secret: "staff only" }], futureSensitiveField: "must not leak",
  focusTicket: { id: "7", customerName: "Ticket Owner", lookupCode: "OWN" }, history: [{ lookupCode: "past" }] };
test("display projection allows multiple counters without identities or internal dispatch data", () => {
  const value = boardSnapshot(snapshot);
  assert.equal(value.calledTickets[0].serviceCounterId, "2");
  assert.equal(value.counterDispatch[0].counterName, "Desk");
  assert.equal(value.nextUp[0].ticketNumber, "P002");
  assert.doesNotMatch(JSON.stringify(value), /SECRET|OTHER|Private|Other Customer|staff only|must not leak|private-board-url|canCallNext|currentTicketId/);
});
test("customer tracking and discovery cannot expose full board lists", () => {
  const own = trackingSnapshot(snapshot);
  assert.equal(own.focusTicket.lookupCode, "OWN");
  assert.deepEqual(own.nextUp, []); assert.deepEqual(own.calledTickets, []); assert.equal(own.current, null);
  assert.equal(queueMetadata(snapshot).focusTicket, null);
  assert.doesNotMatch(JSON.stringify(own), /SECRET|OTHER|Other Customer|P001/);
});

test("public discovery exposes only the display number for an active public-board location", () => {
  const publicLocation = { _id: "location-1", isActive: true, queueBoardPublic: true };
  const publicQueue = discoverySnapshot(snapshot, publicLocation);
  assert.equal(publicQueue.stats.currentTicketNumber, "P001");
  assert.deepEqual(publicQueue, {
    ...queueMetadata(snapshot),
    stats: { waitingCount: 3, currentTicketNumber: "P001" }
  });
  assert.doesNotMatch(JSON.stringify(publicQueue), /SECRET|OTHER|Other Customer|P002|private-board-url|currentTicketId/);

  for (const location of [
    { ...publicLocation, queueBoardPublic: false },
    { ...publicLocation, isActive: false },
    { ...publicLocation, _id: "location-2" },
    undefined
  ]) {
    assert.equal(discoverySnapshot(snapshot, location).stats.currentTicketNumber, null);
  }
  for (const currentTicketNumber of [null, "", { ticketNumber: "P001" }]) {
    const noCurrent = { ...snapshot, stats: { waitingCount: 0, currentTicketNumber } };
    assert.equal(discoverySnapshot(noCurrent, publicLocation).stats.currentTicketNumber, null);
  }
});

test("authorized tracking can expose the public display number alongside only its own ticket", () => {
  const location = { _id: "location-1", isActive: true, queueBoardPublic: true };
  const authorized = trackingSnapshot(snapshot, location);
  assert.deepEqual(authorized, {
    ...discoverySnapshot(snapshot, location),
    focusTicket: snapshot.focusTicket
  });
  assert.equal(authorized.stats.currentTicketNumber, "P001");
  assert.doesNotMatch(JSON.stringify(authorized), /SECRET|OTHER|Other Customer|P002|private-board-url|currentTicketId/);
  assert.equal(trackingSnapshot(snapshot).stats.currentTicketNumber, null);
  assert.equal(trackingSnapshot(snapshot, { ...location, queueBoardPublic: false }).stats.currentTicketNumber, null);
});

test("only the explicit active-owner projection adds a private display number", () => {
  const location = { _id: "location-1", tenantId: "tenant-1", isActive: true, queueBoardPublic: false };
  const ticket = { _id: "7", tenantId: "tenant-1", locationId: "location-1", userId: "owner-id", status: "called" };
  const user = { _id: "owner-id", roles: ["customer"] };
  const expected = trackingSnapshot(snapshot, location);
  assert.deepEqual(ownedTicketTrackingSnapshot(snapshot, location, ticket, user), {
    ...expected,
    stats: { ...expected.stats, currentTicketNumber: "P001" }
  });
  assert.equal(discoverySnapshot(snapshot, location).stats.currentTicketNumber, null);
  assert.equal(expected.stats.currentTicketNumber, null);

  for (const [locationContext, ownTicket, candidate] of [
    [location, { ...ticket, _id: "other" }, user],
    [location, { ...ticket, locationId: "other" }, user],
    [location, { ...ticket, tenantId: "other" }, user],
    [location, { ...ticket, userId: null }, user],
    [location, ticket, { ...user, roles: "customer" }],
    [{ ...location, isActive: false }, ticket, user],
  ]) {
    assert.equal(ownedTicketTrackingSnapshot(snapshot, locationContext, ownTicket, candidate).stats.currentTicketNumber, null);
  }
});

test("public projections retain the non-sensitive email quota policy", () => {
  for (const project of [queueMetadata, boardSnapshot, trackingSnapshot]) {
    assert.equal(project(snapshot).emailQuotaPolicy, "unmetered");
    assert.equal(project({ ...snapshot, emailQuotaPolicy: undefined }).emailQuotaPolicy, undefined);
    assert.doesNotMatch(JSON.stringify(project(snapshot)), /must not leak|staff only|private-board-url/);
  }
});

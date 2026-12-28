const { strict: assert } = require("node:assert");
const test = require("node:test");
const { buildServiceTimeContext, estimateLinearWaitingTicket } = require("../src/services/queueEstimationInputs");

const observedAt = new Date("2026-12-28T04:30:00Z");

function withScheduledMinutes(minutes) {
  return {
    linkedBookingEstimation: {
      scheduledStartAt: observedAt,
      scheduledEndAt: new Date(observedAt.getTime() + minutes * 60_000)
    }
  };
}

function estimate({
  position = 4,
  ticket = withScheduledMinutes(25),
  currentTicket = null,
  serviceTimingEnabled = true,
  averageServiceMinutes = 15
} = {}) {
  const serviceTimeContext = buildServiceTimeContext({
    ticket,
    position,
    waitingTickets: [withScheduledMinutes(10), withScheduledMinutes(20), withScheduledMinutes(15), ticket],
    currentTicket,
    averageServiceMinutes
  });
  return estimateLinearWaitingTicket({ serviceTimeContext, currentTicket, serviceTimingEnabled, observedAt });
}

test("waiting estimates use the tickets ahead and exclude the customer's own service", () => {
  assert.deepEqual(estimate(), { estimatedWaitMinutes: 45, estimatedServiceMinutes: 25 });
  assert.deepEqual(estimate({ ticket: withScheduledMinutes(40) }), { estimatedWaitMinutes: 45, estimatedServiceMinutes: 40 });
  assert.deepEqual(estimate({ position: 1 }), { estimatedWaitMinutes: 0, estimatedServiceMinutes: 25 });
});

test("current service contributes only the nonnegative time remaining from its recorded start", () => {
  const currentTicket = {
    ...withScheduledMinutes(15),
    serviceStartedAt: "2026-12-28T04:20:00Z",
    calledAt: "2026-12-28T04:15:00Z"
  };
  assert.equal(estimate({ currentTicket }).estimatedWaitMinutes, 50);
  assert.equal(estimate({
    currentTicket: { ...currentTicket, serviceStartedAt: "2026-12-28T04:10:00Z" }
  }).estimatedWaitMinutes, 45);
  assert.equal(estimate({
    currentTicket: { ...currentTicket, serviceEndedAt: "2026-12-28T04:27:00Z" }
  }).estimatedWaitMinutes, 45);
});

test("an unstarted call retains its full duration unless the location uses legacy call timing", () => {
  const currentTicket = { calledAt: "2026-12-28T04:20:00Z" };
  assert.equal(estimate({ currentTicket }).estimatedWaitMinutes, 60);
  assert.equal(estimate({ currentTicket, serviceTimingEnabled: false }).estimatedWaitMinutes, 50);
});

test("estimates fall back to the vendor average and skip invalid current or own durations", () => {
  const invalidBooking = withScheduledMinutes(-1);
  assert.equal(estimate({ ticket: invalidBooking }).estimatedServiceMinutes, 15);
  assert.deepEqual(estimate({
    ticket: invalidBooking,
    currentTicket: invalidBooking,
    averageServiceMinutes: "invalid"
  }), { estimatedWaitMinutes: 45, estimatedServiceMinutes: null });
});

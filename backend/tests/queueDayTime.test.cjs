const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getWarningPhase,
  resolveEffectiveStoreInterval,
  resolveNextEffectiveStoreInterval
} = require("../src/services/queueDayTime");

function weeklyHours(overrides) {
  return Array.from({ length: 7 }, (_, weekday) => ({
    weekday,
    opensAt: "09:00",
    closesAt: "17:00",
    isClosed: true,
    ...overrides[weekday]
  }));
}

test("resolves same-day effective hours in the location timezone", () => {
  const interval = resolveEffectiveStoreInterval({
    now: new Date("2026-07-31T04:00:00.000Z"),
    timezone: "Asia/Manila",
    hours: weeklyHours({ 5: { isClosed: false } })
  });
  assert.equal(interval.businessDate, "2026-07-31");
  assert.equal(interval.opensAt.toISOString(), "2026-07-31T01:00:00.000Z");
  assert.equal(interval.closesAt.toISOString(), "2026-07-31T09:00:00.000Z");
});

test("an overnight interval retains the opening date as its business date", () => {
  const interval = resolveEffectiveStoreInterval({
    now: new Date("2026-07-31T17:30:00.000Z"),
    timezone: "Asia/Manila",
    hours: weeklyHours({
      5: { opensAt: "22:00", closesAt: "02:00", isClosed: false }
    })
  });
  assert.equal(interval.businessDate, "2026-07-31");
  assert.equal(interval.isOvernight, true);
  assert.equal(interval.closesAt.toISOString(), "2026-07-31T18:00:00.000Z");
});

test("equal opening and closing times represent a 24-hour interval", () => {
  const interval = resolveEffectiveStoreInterval({
    now: new Date("2026-07-31T12:00:00.000Z"),
    timezone: "Asia/Manila",
    hours: weeklyHours({
      5: { opensAt: "00:00", closesAt: "00:00", isClosed: false }
    })
  });
  assert.equal(interval.isTwentyFourHours, true);
  assert.equal(
    interval.closesAt.getTime() - interval.opensAt.getTime(),
    24 * 60 * 60 * 1000
  );
});

test("closed and missing-hour days do not produce an eligible interval", () => {
  assert.equal(resolveEffectiveStoreInterval({
    now: new Date("2026-07-31T04:00:00.000Z"),
    timezone: "Asia/Manila",
    hours: weeklyHours({})
  }), null);
});

test("resolves the next same-business-date window for split hours", () => {
  const interval = resolveNextEffectiveStoreInterval({
    now: new Date("2026-07-31T04:00:00.000Z"),
    timezone: "Asia/Manila",
    hours: [
      { weekday: 5, opensAt: "09:00", closesAt: "11:00", isClosed: false },
      { weekday: 5, opensAt: "15:00", closesAt: "20:00", isClosed: false }
    ]
  });
  assert.equal(interval.businessDate, "2026-07-31");
  assert.equal(interval.opensAt.toISOString(), "2026-07-31T07:00:00.000Z");
  assert.equal(interval.closesAt.toISOString(), "2026-07-31T12:00:00.000Z");
});

test("next window stays on the prior business date across local midnight", () => {
  const hours = [
    { weekday: 5, opensAt: "22:00", closesAt: "23:00", isClosed: false },
    { weekday: 5, opensAt: "23:30", closesAt: "01:30", isClosed: false },
    { weekday: 6, opensAt: "02:00", closesAt: "04:00", isClosed: false }
  ];
  const interval = resolveNextEffectiveStoreInterval({
    now: new Date("2026-07-31T15:20:00.000Z"),
    after: new Date("2026-07-31T15:00:00.000Z"),
    businessDate: "2026-07-31", timezone: "Asia/Manila", hours
  });
  assert.equal(interval.businessDate, "2026-07-31");
  assert.equal(interval.closesAt.toISOString(), "2026-07-31T17:30:00.000Z");
  assert.equal(resolveNextEffectiveStoreInterval({
    now: new Date("2026-07-31T17:31:00.000Z"),
    after: new Date("2026-07-31T17:30:00.000Z"),
    businessDate: "2026-07-31", timezone: "Asia/Manila", hours
  }), null);
});

test("next window may already be active when reconciliation runs late", () => {
  const interval = resolveNextEffectiveStoreInterval({
    now: new Date("2026-07-31T08:00:00.000Z"),
    after: new Date("2026-07-31T03:00:00.000Z"),
    businessDate: "2026-07-31", timezone: "Asia/Manila",
    hours: [
      { weekday: 5, opensAt: "09:00", closesAt: "11:00", isClosed: false },
      { weekday: 5, opensAt: "15:00", closesAt: "20:00", isClosed: false }
    ]
  });
  assert.equal(interval.opensAt.toISOString(), "2026-07-31T07:00:00.000Z");
});

test("late reconciliation retains continuity across already-ended adjacent windows", () => {
  const hours = [
    { weekday: 5, opensAt: "09:00", closesAt: "11:00", isClosed: false },
    { weekday: 5, opensAt: "11:00", closesAt: "13:00", isClosed: false },
    { weekday: 5, opensAt: "13:00", closesAt: "17:00", isClosed: false }
  ];
  const result = resolveNextEffectiveStoreInterval({
    now: new Date("2026-07-31T05:30:00.000Z"),
    after: new Date("2026-07-31T03:00:00.000Z"),
    businessDate: "2026-07-31", timezone: "Asia/Manila", hours
  });
  assert.equal(result.opensAt.toISOString(), "2026-07-31T05:00:00.000Z");
  assert.equal(result.continuousFromAfter, true);
  const withGap = resolveNextEffectiveStoreInterval({
    now: new Date("2026-07-31T05:30:00.000Z"),
    after: new Date("2026-07-31T03:00:00.000Z"),
    businessDate: "2026-07-31", timezone: "Asia/Manila",
    hours: [hours[0], { ...hours[1], opensAt: "11:30" }, hours[2]]
  });
  assert.equal(withGap.continuousFromAfter, false);
  const bridgedByExtension = resolveNextEffectiveStoreInterval({
    now: new Date("2026-07-31T06:00:00.000Z"),
    after: new Date("2026-07-31T03:00:00.000Z"),
    coveredThrough: new Date("2026-07-31T03:30:00.000Z"),
    businessDate: "2026-07-31", timezone: "Asia/Manila",
    hours: [hours[0], { weekday: 5, opensAt: "11:15", closesAt: "13:00", isClosed: false }, hours[2]]
  });
  assert.equal(bridgedByExtension.continuousFromAfter, true);
});

test("an extended queue day re-enters warning before its new deadline", () => {
  const now = new Date("2026-07-31T08:50:00.000Z");
  assert.equal(getWarningPhase({
    state: "open",
    effectiveClosesAt: "2026-07-31T09:00:00.000Z",
    currentClosesAt: "2026-07-31T09:00:00.000Z",
    deadlineVersion: 1
  }, now), "warning");
  assert.equal(getWarningPhase({
    state: "open",
    effectiveClosesAt: "2026-07-31T09:00:00.000Z",
    currentClosesAt: "2026-07-31T09:00:00.000Z",
    deadlineVersion: 2
  }, now), "warning");
  assert.equal(getWarningPhase({
    state: "open",
    effectiveClosesAt: "2026-07-31T09:00:00.000Z",
    currentClosesAt: "2026-07-31T09:20:00.000Z",
    deadlineVersion: 2
  }, now), "extended");
  assert.equal(getWarningPhase({
    state: "open",
    effectiveClosesAt: "2026-07-31T09:00:00.000Z",
    currentClosesAt: "2026-07-31T08:49:59.000Z",
    deadlineVersion: 2
  }, now), "overdue");
  assert.equal(getWarningPhase({
    state: "open", effectiveClosesAt: "2026-07-31T09:20:00.000Z",
    currentClosesAt: "2026-07-31T09:20:00.000Z", deadlineVersion: 3
  }, now), "normal");
});

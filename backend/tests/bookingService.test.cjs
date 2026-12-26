const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const FIXED_NOW = Date.parse("2026-07-05T00:00:00.000Z");
const originalDateNow = Date.now;

test.before(() => {
  Date.now = () => FIXED_NOW;
});

test.after(() => {
  Date.now = originalDateNow;
});

function resolveMockPath(requestPath, baseDir) {
  if (!requestPath.startsWith(".")) {
    return require.resolve(requestPath, { paths: [baseDir] });
  }

  const absoluteBase = path.resolve(baseDir, requestPath);
  const candidates = [
    absoluteBase,
    `${absoluteBase}.js`,
    `${absoluteBase}.ts`,
    path.join(absoluteBase, "index.js"),
    path.join(absoluteBase, "index.ts")
  ];

  for (const candidate of candidates) {
    try {
      return require.resolve(candidate);
    } catch {
      // Try the next candidate.
    }
  }

  throw new Error(`Unable to resolve mock path: ${requestPath}`);
}

function requireWithMocks(targetPath, mocks) {
  const fixture = require('./helpers/maintenanceFixture.cjs');
  mocks = { '../config/db': fixture.database, './platformMaintenanceService': fixture.maintenance, ...mocks };
  const resolvedTarget = require.resolve(targetPath);
  const originals = new Map();

  try {
    for (const [requestPath, mockExports] of Object.entries(mocks)) {
      const resolvedDependency = resolveMockPath(requestPath, path.dirname(resolvedTarget));
      originals.set(resolvedDependency, require.cache[resolvedDependency]);
      require.cache[resolvedDependency] = {
        id: resolvedDependency,
        filename: resolvedDependency,
        loaded: true,
        exports: mockExports
      };
    }

    delete require.cache[resolvedTarget];
    return require(resolvedTarget);
  } finally {
    delete require.cache[resolvedTarget];
    for (const [resolvedDependency, originalEntry] of originals.entries()) {
      if (originalEntry) {
        require.cache[resolvedDependency] = originalEntry;
      } else {
        delete require.cache[resolvedDependency];
      }
    }
  }
}

const tenant = {
  _id: "tenant-1",
  slug: "demo",
  name: "Demo Tenant",
  publicProfileEnabled: true,
  vendorApprovalStatus: "approved"
};

const location = {
  _id: "location-1",
  tenantId: "tenant-1",
  slug: "main",
  name: "Main Branch",
  timezone: "Asia/Manila",
  isActive: true
};

const service = {
  _id: "service-1",
  tenantId: "tenant-1",
  name: "Consultation",
  slug: "consultation",
  durationMinutes: 60,
  allowBookingQuantity: false,
  bookingQuantityLabel: "Units",
  isActive: true
};

function buildBookingService({
  sendEmail = async () => {},
  scopedTransaction,
  checkInClock = () => new Date(),
  serviceOverride = {},
  servicesBySlug = {},
  locationOverride = {},
  locationServiceOverride = {},
  availability,
  hours = [],
  listHoursByLocationId = async () => hours,
  countOverlappingActiveBookings = async () => 0,
  countOverlappingActiveCapacityHolds = async () => 0,
  expirePendingBookings = async () => [],
  listPendingBookingExpiryScopes = async () => [],
  createBooking = async () => ({ _id: "booking-1", reference: "BKG-TEST", customerEmail: "customer@example.com", notifyBySms: false }),
  uploadPaymentProof = async ({ booking, body, fileBuffer }) => ({
    bookingId: booking._id,
    proof: body,
    fileBufferLength: fileBuffer.length
  }),
  findBookingById = async () => null,
  findBookingByIdForUpdate = findBookingById,
  findVendorBookingCustomer = async () => null,
  enqueueVendorBookingEmail = async () => {},
  listBookingsForCheckInReminder,
  markBookingCheckInReminderSent,
  updateBooking = async () => null,
  consumeAllowance,
  getVerifiedBookingPayload = async () => ({
    otpId: "booking-otp-1",
    contactVerifiedAt: "2026-07-06T00:30:00.000Z",
    contactVerificationChannel: "email",
    payload: {
      tenantSlug: "demo",
      locationSlug: "main",
      serviceSlug: "consultation",
      scheduledStartAt: "2026-07-06T01:00:00.000Z",
      customerName: "Customer One",
      customerEmail: "customer@example.com",
      customerPhone: "09171234567",
      notifyBySms: false,
      notes: ""
    }
  }),
  getBookingSmsFeeForTenant = async () => ({ enabled: false, amountCents: 0, currency: "PHP", displayAmount: "PHP 0.00", planSlug: "economical" }),
  shouldChargeBookingSmsFee = () => false,
  assertPaidBookingSmsPayment = async () => {},
  createTicketForTenantInTransaction = async () => ({
    _id: "ticket-1",
    ticketNumber: "D001",
    lookupCode: "LOOKUP1",
    status: "waiting"
  }),
  assertQueueIntakeOpen = async () => {},
  maybeNotifyUpcomingTickets = async () => {},
  maybeAutoPauseQueueDay = async () => {},
  publishSnapshot = async () => ({}),
  pushNotificationService = {
    notifyVendorBookingIntake: async () => ({}),
    notifyVendorPaymentProofReview: async () => ({}),
    notifyCustomerBookingUpdate: async () => ({})
  }
}) {
  const queueServiceMock = {
    assertQueueIntakeOpen,
    createTicketForTenantInTransaction,
    maybeNotifyUpcomingTickets,
    maybeAutoPauseQueueDay,
    publishSnapshot
  };
  const bookingService = requireWithMocks("../src/services/bookingService.js", {
    "./queueTypeService": { execution: async () => ({ type: "simple", capabilities: { simple: true } }) },
    "../repositories/resourceLedger": {
      withSystemExpiryTransaction: async (_options, callback) => callback({query:async () => ({rows:[]})},{}),
      withScopeTransaction: scopedTransaction || (async (options, callback) => {
        const client = { query: async (sql) => ({ rows: sql.includes('clock_timestamp() AS now') ? [{ now: checkInClock() }] : sql.includes('FROM platform_maintenance') ? [require('./helpers/maintenanceFixture.cjs').row] : sql.includes("FROM users") ? [{ id: options.actorUserId, role: "owner", roles: [] }] : [] }) };
        if (await options.authorize(client, options) !== true) {
          const error = new Error("Resource operation is not authorized.");
          error.statusCode = 403;
          throw error;
        }
        return callback(client, {});
      })
    },
    "../config/db": {
      withTransaction: async (callback) => callback({ query: async () => ({ rows: [] }) })
    },
    "../repositories/bookings": {
      createBooking,
      countOverlappingActiveBookings,
      expirePendingBookings,
      listPendingBookingExpiryScopes,
      getPendingBookingExpiryCutoff: async () => new Date().toISOString(),
      findBookingById,
      findBookingByIdForUpdate,
      ...(listBookingsForCheckInReminder ? { listBookingsForCheckInReminder } : {}),
      ...(markBookingCheckInReminderSent ? { markBookingCheckInReminderSent } : {}),
      updateBooking
    },
    "../repositories/vendorBookingCustomers": {
      find: findVendorBookingCustomer,
      hasCurrentVerifiedEmail: async () => true
    },
    "./vendorBookingEmailService": { enqueue: enqueueVendorBookingEmail },
    "../repositories/groupFundedBookings": {
      countOverlappingActiveCapacityHolds
    },
    "../repositories/tenants": {
      findTenantBySlug: async (slug) => (slug === "demo" ? tenant : null),
      findTenantById: async (id) => (String(id) === String(tenant._id) ? tenant : null)
    },
    "../repositories/storeLocations": {
      findLocationByTenantAndSlug: async (_tenantId, slug) => (slug === "main" ? { ...location, ...locationOverride } : null),
      findLocationById: async (id) => (String(id) === String(location._id) ? { ...location, ...locationOverride } : null),
      listHoursByLocationId
    },
    "../repositories/locationServices": {
      findLocationServiceByLocationAndServiceId: async (_tenantId, _locationId, _serviceId) => ({
        _id: "location-service-1",
        tenantId: tenant._id,
        locationId: location._id,
        serviceId: service._id,
        capacity: 1,
        isActive: true,
        sortOrder: 0,
        priceAmountCents: null,
        priceDisplay: null,
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
        ...locationServiceOverride
      })
    },
    "../repositories/vendorServices": {
      normalizeServiceSlug: (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
      findServiceByTenantAndId: async (_tenantId, id) =>
        [{ ...service, ...serviceOverride }, ...Object.values(servicesBySlug)].find(item => item._id === id) || null,
      findServiceByTenantAndSlug: async (_tenantId, slug) => {
        if (servicesBySlug[slug]) return servicesBySlug[slug];
        return slug === "consultation" ? { ...service, ...serviceOverride } : null;
      }
    },
    "../repositories/vendorAvailability": {
      listAvailabilityByLocation: async () => availability
    },
    "./bookingOtpService": {
      getVerifiedBookingPayload,
      consumeBookingVerificationToken: async () => {}
    },
    "./bookingSmsAlertPaymentService": {
      getBookingSmsFeeForTenant,
      shouldChargeBookingSmsFee,
      assertPaidBookingSmsPayment
    },
    "./notificationService": {
      sendEmail,
      sendSms: async () => {}
    },
    "./pushNotificationService": pushNotificationService,
    "./entitlementAdmissionService": {
      admit: async () => ({ allowed: true, enforced: false })
    },
    ...(consumeAllowance ? { "./allowanceService": { consumeAllowance } } : {}),
    "./paymentProofStorageService": {
      assertUploadMetadata: () => {},
      assertObjectKeyBelongsToBooking: (_booking, objectKey) => objectKey,
      createUpload: async ({ booking, body }) => ({
        bookingId: booking._id,
        proof: body
      }),
      uploadBinary: uploadPaymentProof,
      createViewAccess: async ({ booking }) => ({
        bookingId: booking._id,
        objectKey: `payment-proofs/tenants/${booking.tenantId}/bookings/${booking._id}/proof.png`
      })
    },
    "./queueService": queueServiceMock
  });
  bookingService._setQueueServiceForTest(queueServiceMock);
  return bookingService;
}

test("booking slots generate service-duration Asia/Manila starts that fit explicit availability", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "11:00",
          capacity: 2,
          isActive: true
        }
      ],
      exceptions: []
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });

  assert.deepEqual(slots.map((slot) => slot.startAt), [
    "2026-07-06T01:00:00.000Z",
    "2026-07-06T02:00:00.000Z"
  ]);
  assert.equal(slots.every((slot) => slot.isAvailable && slot.remainingCapacity === 2), true);
});

test("booking slots use the selected service duration as the interval", async () => {
  const bookingService = buildBookingService({
    serviceOverride: {
      durationMinutes: 45
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "12:00",
          capacity: 2,
          isActive: true
        }
      ],
      exceptions: []
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });

  assert.deepEqual(
    slots.map((slot) => [slot.startAt, slot.endAt]),
    [
      ["2026-07-06T01:00:00.000Z", "2026-07-06T01:45:00.000Z"],
      ["2026-07-06T01:45:00.000Z", "2026-07-06T02:30:00.000Z"],
      ["2026-07-06T02:30:00.000Z", "2026-07-06T03:15:00.000Z"],
      ["2026-07-06T03:15:00.000Z", "2026-07-06T04:00:00.000Z"]
    ]
  );
});

test("booking slots use booking quantity to set the customer-facing interval", async () => {
  const bookingService = buildBookingService({
    serviceOverride: {
      allowBookingQuantity: true,
      bookingQuantityLabel: "Hours"
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "13:00",
          capacity: 2,
          isActive: true
        }
      ],
      exceptions: []
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06",
    bookingQuantity: 2
  });

  assert.deepEqual(
    slots.map((slot) => [slot.startAt, slot.endAt]),
    [
      ["2026-07-06T01:00:00.000Z", "2026-07-06T03:00:00.000Z"],
      ["2026-07-06T03:00:00.000Z", "2026-07-06T05:00:00.000Z"]
    ]
  );
});

test("composed slots resolve parallel service intervals only when every court is available", async () => {
  let occupied = false;
  const vipCourt = {
    _id: "service-2", tenantId: "tenant-1", name: "VIP Court", slug: "vip-court",
    durationMinutes: 60, allowBookingQuantity: false, isActive: true
  };
  const bookingService = buildBookingService({
    servicesBySlug: { "vip-court": vipCourt },
    countOverlappingActiveBookings: async (_tenantId, options) => occupied && options.startsAt === "2026-07-06T02:00:00.000Z" ? 1 : 0,
    availability: {
      blocks: [
        { _id: "court-1", serviceId: "service-1", weekday: 1, startsAt: "09:00", endsAt: "12:00", capacity: 1, isActive: true },
        { _id: "vip", serviceId: "service-2", weekday: 1, startsAt: "10:00", endsAt: "12:00", capacity: 1, isActive: true }
      ],
      exceptions: []
    }
  });

  const request = {
    tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", executionMode: "parallel",
    items: [{ serviceSlug: "consultation" }, { serviceSlug: "vip-court" }]
  };
  const result = await bookingService.evaluateComposedBookingSlots(request);

  assert.deepEqual(result.slots.map((slot) => slot.startAt), ["2026-07-06T02:00:00.000Z", "2026-07-06T02:30:00.000Z", "2026-07-06T03:00:00.000Z"]);
  assert.deepEqual(result.slots[0].items.map((item) => [item.serviceSlug, item.startAt, item.endAt]), [
    ["consultation", "2026-07-06T02:00:00.000Z", "2026-07-06T03:00:00.000Z"],
    ["vip-court", "2026-07-06T02:00:00.000Z", "2026-07-06T03:00:00.000Z"]
  ]);
  occupied = true;
  const limited = await bookingService.evaluateComposedBookingSlots(request);
  assert.deepEqual(limited.unavailableReasons, ["capacity_full", "outside_availability"]);
  assert.deepEqual(limited.slots.map(slot => slot.startAt), ["2026-07-06T02:30:00.000Z", "2026-07-06T03:00:00.000Z"]);
});

test("composed slots resolve sequential salon-service intervals in the requested order", async () => {
  const shave = {
    _id: "service-2", tenantId: "tenant-1", name: "Shave", slug: "shave",
    durationMinutes: 30, allowBookingQuantity: false, isActive: true
  };
  const bookingService = buildBookingService({
    servicesBySlug: { shave },
    availability: {
      blocks: [{ _id: "all", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "12:00", capacity: 2, isActive: true }],
      exceptions: []
    }
  });

  const result = await bookingService.evaluateComposedBookingSlots({
    tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", executionMode: "sequential",
    items: [{ serviceSlug: "consultation" }, { serviceSlug: "shave" }]
  });

  assert.deepEqual(result.slots[0].items.map((item) => [item.startAt, item.endAt]), [
    ["2026-07-06T01:00:00.000Z", "2026-07-06T02:00:00.000Z"],
    ["2026-07-06T02:00:00.000Z", "2026-07-06T02:30:00.000Z"]
  ]);
  assert.equal(result.slots[0].endAt, "2026-07-06T02:30:00.000Z");
});

test("composed slots reject mixed manual-payment requirements", async () => {
  const manualService = {
    _id: "service-2", tenantId: "tenant-1", name: "Manual", slug: "manual",
    durationMinutes: 30, allowBookingQuantity: false, manualPaymentRequired: true, isActive: true
  };
  const bookingService = buildBookingService({
    servicesBySlug: { manual: manualService },
    locationOverride: {
      paymentQrActive: true,
      paymentMethodLabel: "GCash",
      paymentAccountDisplayName: "Demo account",
      paymentQrImageUrl: "https://example.com/qr.png"
    },
    availability: { blocks: [], exceptions: [] }
  });

  await assert.rejects(
    bookingService.evaluateComposedBookingSlots({
      tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", executionMode: "parallel",
      items: [{ serviceSlug: "consultation" }, { serviceSlug: "manual" }]
    }),
    /same payment requirement/
  );
});

test("booking slots apply unavailable exceptions before available exception windows", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: null,
          weekday: 1,
          startsAt: "09:00",
          endsAt: "12:00",
          capacity: 2,
          isActive: true
        }
      ],
      exceptions: [
        {
          serviceId: null,
          exceptionDate: "2026-07-06",
          startsAt: "10:00",
          endsAt: "11:00",
          isAvailable: false,
          capacity: null
        },
        {
          serviceId: "service-1",
          exceptionDate: "2026-07-06",
          startsAt: "13:00",
          endsAt: "14:00",
          isAvailable: true,
          capacity: 1
        }
      ]
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });

  assert.deepEqual(slots.map((slot) => slot.startAt), [
    "2026-07-06T01:00:00.000Z",
    "2026-07-06T03:00:00.000Z",
    "2026-07-06T05:00:00.000Z"
  ]);
});

test("booking creation rejects a blocked availability exception even when the stored date is a Date object", async () => {
  const bookingService = buildBookingService({
    getVerifiedBookingPayload: async () => ({
      otpId: "booking-otp-1",
      contactVerifiedAt: "2026-07-23T00:30:00.000Z",
      contactVerificationChannel: "email",
      payload: {
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: "2026-07-23T05:00:00.000Z",
        bookingQuantity: 1,
        customerName: "Customer One",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567",
        notifyBySms: false,
        notes: ""
      }
    }),
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: null,
          weekday: 4,
          startsAt: "09:00",
          endsAt: "17:00",
          capacity: 2,
          isActive: true
        }
      ],
      exceptions: [
        {
          serviceId: null,
          exceptionDate: new Date("2026-07-23T00:00:00.000Z"),
          startsAt: "13:00",
          endsAt: "15:00",
          isAvailable: false,
          capacity: null
        }
      ]
    }
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerBooking({
        user: { _id: "user-1", email: "customer@example.com", name: "Customer One" },
        body: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-23T05:00:00.000Z",
          bookingQuantity: 1,
          customerName: "Customer One",
          customerEmail: "customer@example.com",
          customerPhone: "09171234567",
          bookingVerificationToken: "token"
        }
      }),
    (error) => error.statusCode === 409 && /not available for booking/i.test(error.message)
  );
});

test("booking slots fall back to store hours when no booking availability exists", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [],
      exceptions: []
    },
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "10:00", isClosed: false }
    ]
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });

  assert.deepEqual(slots, [
    {
      startAt: "2026-07-06T01:00:00.000Z",
      endAt: "2026-07-06T02:00:00.000Z",
      remainingCapacity: 1,
      isAvailable: true
    }
  ]);
});

function splitMondayHours() {
  return [
    { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
    { weekday: 1, opensAt: "13:00", closesAt: "17:00", isClosed: false }
  ];
}

for (const { title, availability } of [
  {
    title: "booking slots reject split-hour gaps despite a broad weekly block",
    availability: {
      blocks: [{ _id: "block-1", serviceId: "service-1", weekday: 1, startsAt: "09:00", endsAt: "17:00", capacity: 1, isActive: true }],
      exceptions: []
    }
  },
  {
    title: "available exceptions and active blocks cannot reopen a split-hour gap",
    availability: {
      blocks: [{ _id: "block-1", serviceId: "service-1", weekday: 1, startsAt: "12:00", endsAt: "13:00", capacity: 1, isActive: true }],
      exceptions: [{ serviceId: "service-1", exceptionDate: "2026-07-06", startsAt: "12:00", endsAt: "13:00", isAvailable: true, capacity: 1 }]
    }
  }
]) {
  test(title, async () => {
    const bookingService = buildBookingService({ availability, hours: splitMondayHours() });
    const slots = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06" });
    assert.equal(slots.some((slot) => slot.startAt === "2026-07-06T04:00:00.000Z"), false);
  });
}

test("booking slots use the location timezone for scheduled instants", async () => {
  const bookingService = buildBookingService({
    locationOverride: { timezone: "America/New_York" },
    availability: { blocks: [{ _id: "block-1", serviceId: "service-1", weekday: 1, startsAt: "09:00", endsAt: "11:00", capacity: 1, isActive: true }], exceptions: [] }
  });
  const slots = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06" });
  assert.deepEqual(slots.map((slot) => slot.startAt), ["2026-07-06T13:00:00.000Z", "2026-07-06T14:00:00.000Z"]);
});

test("store-hour fallback includes overnight carry-over on the following date", async () => {
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 1, opensAt: "22:00", closesAt: "02:00", isClosed: false }]
  });
  const slots = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-07" });
  assert.deepEqual(slots.map((slot) => slot.startAt), ["2026-07-06T16:00:00.000Z", "2026-07-06T17:00:00.000Z"]);
});

test("a 24-hour store window belongs to its configured weekday and carries into the next morning", async () => {
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 1, opensAt: "09:00", closesAt: "09:00", isClosed: false }]
  });
  const monday = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06" });
  const tuesday = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-07" });
  const wednesday = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-08" });
  assert.equal(monday[0].startAt, "2026-07-06T01:00:00.000Z");
  assert.equal(tuesday.at(-1).startAt, "2026-07-07T00:00:00.000Z");
  assert.deepEqual(wednesday, []);
});

test("weekday selection for UTC+14 follows the selected local calendar date", async () => {
  const bookingService = buildBookingService({
    locationOverride: { timezone: "Pacific/Kiritimati" },
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 1, opensAt: "09:00", closesAt: "11:00", isClosed: false }]
  });
  const monday = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06" });
  assert.deepEqual(monday.map((slot) => slot.startAt), ["2026-07-05T19:00:00.000Z", "2026-07-05T20:00:00.000Z"]);
});

test("date-only availability exceptions keep their calendar day across branch timezones", async () => {
  for (const [timezone, expectedStartAt] of [
    ["America/New_York", "2026-07-06T13:00:00.000Z"],
    ["Pacific/Kiritimati", "2026-07-05T19:00:00.000Z"]
  ]) {
    for (const exceptionDate of [new Date("2026-07-06T00:00:00.000Z"), "2026-07-06"]) {
      const base = { locationOverride: { timezone }, hours: [{ weekday: 1, opensAt: "09:00", closesAt: "11:00", isClosed: false }] };
      const available = buildBookingService({ ...base, availability: {
        blocks: [{ _id: "later", serviceId: "service-1", weekday: 1, startsAt: "10:00", endsAt: "11:00", capacity: 1, isActive: true }],
        exceptions: [{ serviceId: "service-1", exceptionDate, startsAt: "09:00", endsAt: "10:00", isAvailable: true, capacity: 1 }]
      } });
      const blocked = buildBookingService({ ...base, availability: {
        blocks: [{ _id: "all", serviceId: "service-1", weekday: 1, startsAt: "09:00", endsAt: "11:00", capacity: 1, isActive: true }],
        exceptions: [{ serviceId: "service-1", exceptionDate, startsAt: "09:00", endsAt: "10:00", isAvailable: false, capacity: 1 }]
      } });
      const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06" };
      assert.equal((await available.listBookingSlots(request)).some((slot) => slot.startAt === expectedStartAt), true);
      assert.equal((await blocked.listBookingSlots(request)).some((slot) => slot.startAt === expectedStartAt), false);
    }
  }
});

test("spring DST gap never emits a slot at a nonexistent local time", async () => {
  const bookingService = buildBookingService({
    locationOverride: { timezone: "America/New_York" },
    serviceOverride: { durationMinutes: 30 },
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 0, opensAt: "01:00", closesAt: "04:00", isClosed: false }]
  });
  const slots = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2027-03-14", slotIntervalMinutes: 30 });
  assert.deepEqual(slots.map((slot) => slot.startAt), [
    "2027-03-14T06:00:00.000Z", "2027-03-14T06:30:00.000Z",
    "2027-03-14T07:00:00.000Z", "2027-03-14T07:30:00.000Z"
  ]);
});

test("fall DST overlap emits both distinct occurrences for ordinary and composed slots", async () => {
  const bookingService = buildBookingService({
    locationOverride: { timezone: "America/New_York" },
    serviceOverride: { durationMinutes: 30 },
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 0, opensAt: "01:00", closesAt: "02:00", isClosed: false }]
  });
  const request = { tenantSlug: "demo", locationSlug: "main", date: "2027-11-07", slotIntervalMinutes: 30 };
  const ordinary = await bookingService.listBookingSlots({ ...request, serviceSlug: "consultation" });
  const composed = await bookingService.evaluateComposedBookingSlots({ ...request, items: [{ serviceSlug: "consultation" }], executionMode: "parallel" });
  const expected = ["2027-11-07T05:00:00.000Z", "2027-11-07T05:30:00.000Z", "2027-11-07T06:00:00.000Z", "2027-11-07T06:30:00.000Z"];
  assert.deepEqual(ordinary.map((slot) => slot.startAt), expected);
  assert.deepEqual(composed.slots.map((slot) => slot.startAt), expected);
  const funded = await bookingService.listGroupFundedCandidateSlots({ ...request, durationMinutes: 30 });
  assert.deepEqual(funded.map((slot) => slot.startAt), expected);
});

test("elapsed booking duration can use the repeated fall hour inside a short wall-clock window", async () => {
  const bookingService = buildBookingService({
    locationOverride: { timezone: "America/New_York" },
    serviceOverride: { durationMinutes: 90 },
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 0, opensAt: "01:00", closesAt: "02:00", isClosed: false }]
  });
  const request = { tenantSlug: "demo", locationSlug: "main", date: "2027-11-07", slotIntervalMinutes: 30 };
  const expected = ["2027-11-07T05:00:00.000Z", "2027-11-07T05:30:00.000Z"];
  const ordinary = await bookingService.listBookingSlots({ ...request, serviceSlug: "consultation" });
  const composed = await bookingService.evaluateComposedBookingSlots({ ...request, items: [{ serviceSlug: "consultation" }], executionMode: "parallel" });
  const funded = await bookingService.listGroupFundedCandidateSlots({ ...request, durationMinutes: 90 });
  assert.deepEqual(ordinary.map((slot) => slot.startAt), expected);
  assert.deepEqual(composed.slots.map((slot) => slot.startAt), expected);
  assert.deepEqual(funded.map((slot) => slot.startAt), expected);
});

test("fall-clock timed exceptions check every occupied occurrence without blocking unrelated repeated minutes", async () => {
  const base = {
    locationOverride: { timezone: "America/New_York" },
    availability: { blocks: [], exceptions: [{ exceptionDate: "2027-11-07", startsAt: "01:45", endsAt: "02:00", isAvailable: false }] },
    hours: [{ weekday: 0, opensAt: "00:00", closesAt: "04:00", isClosed: false }]
  };
  const hour = buildBookingService({ ...base, serviceOverride: { durationMinutes: 60 } });
  const halfHour = buildBookingService({ ...base, serviceOverride: { durationMinutes: 30 } });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2027-11-07", slotIntervalMinutes: 30 };
  const hourSlots = await hour.listBookingSlots(request);
  const shortSlots = await halfHour.listBookingSlots(request);
  assert.equal(hourSlots.some((slot) => slot.startAt === "2027-11-07T05:30:00.000Z"), false);
  assert.equal(shortSlots.some((slot) => slot.startAt === "2027-11-07T06:00:00.000Z"), true);
  assert.equal(shortSlots.some((slot) => slot.startAt === "2027-11-07T06:30:00.000Z"), false);
  const schedule = {
    tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "America/New_York" }, service,
    scheduledStartAt: new Date("2027-11-07T05:30:00.000Z"), scheduledEndAt: new Date("2027-11-07T06:30:00.000Z")
  };
  await assert.rejects(hour.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);

  const availableRules = {
    blocks: [{ _id: "later", serviceId: null, weekday: 0, startsAt: "03:00", endsAt: "04:00", capacity: 1, isActive: true }],
    exceptions: [{ exceptionDate: "2027-11-07", startsAt: "01:30", endsAt: "02:00", isAvailable: true, capacity: 1 }]
  };
  const available = buildBookingService({ ...base, serviceOverride: { durationMinutes: 60 }, availability: availableRules });
  assert.equal((await available.listBookingSlots(request)).some((slot) => slot.startAt === "2027-11-07T05:30:00.000Z"), false);
  await assert.rejects(available.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
  const availableHalfHour = buildBookingService({ ...base, serviceOverride: { durationMinutes: 30 }, availability: availableRules });
  assert.equal((await availableHalfHour.listBookingSlots(request)).some((slot) => slot.startAt === "2027-11-07T06:30:00.000Z"), true);
});

test("fall-clock weekly blocks cover every occupied occurrence before slot and final admission", async () => {
  const base = {
    locationOverride: { timezone: "America/New_York" },
    hours: [{ weekday: 0, opensAt: "00:00", closesAt: "04:00", isClosed: false }]
  };
  const shortBlock = { _id: "short", serviceId: "service-1", weekday: 0, startsAt: "01:30", endsAt: "02:00", capacity: 1, isActive: true };
  const broadBlock = { ...shortBlock, _id: "broad", startsAt: "01:00" };
  const short = buildBookingService({ ...base, serviceOverride: { durationMinutes: 60 }, availability: { blocks: [shortBlock], exceptions: [] } });
  const broad = buildBookingService({ ...base, serviceOverride: { durationMinutes: 60 }, availability: { blocks: [broadBlock], exceptions: [] } });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2027-11-07", slotIntervalMinutes: 30 };
  const repeatedStart = "2027-11-07T05:30:00.000Z";
  assert.equal((await short.listBookingSlots(request)).some((slot) => slot.startAt === repeatedStart), false);
  assert.equal((await broad.listBookingSlots(request)).some((slot) => slot.startAt === repeatedStart), true);
  assert.equal((await short.evaluateComposedBookingSlots({ ...request, items: [{ serviceSlug: "consultation" }], executionMode: "parallel" })).slots.some((slot) => slot.startAt === repeatedStart), false);
  const schedule = {
    tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "America/New_York" }, service,
    scheduledStartAt: new Date(repeatedStart), scheduledEndAt: new Date("2027-11-07T06:30:00.000Z")
  };
  await assert.rejects(short.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
  await assert.doesNotReject(broad.assertServiceScheduleAvailability(schedule));
  const halfHour = buildBookingService({ ...base, serviceOverride: { durationMinutes: 30 }, availability: { blocks: [shortBlock], exceptions: [] } });
  const shortSlots = await halfHour.listBookingSlots(request);
  assert.equal(shortSlots.some((slot) => slot.startAt === repeatedStart), true);
  assert.equal(shortSlots.some((slot) => slot.startAt === "2027-11-07T06:30:00.000Z"), true);
});

test("fall-clock weekly containment retains previous-day overnight carry and full-day rules", async () => {
  const base = { locationOverride: { timezone: "America/New_York" }, serviceOverride: { durationMinutes: 60 } };
  const previousCarry = buildBookingService({ ...base,
    hours: [{ weekday: 6, opensAt: "22:00", closesAt: "02:00", isClosed: false }],
    availability: { blocks: [{ _id: "carry", serviceId: "service-1", weekday: 6, startsAt: "22:00", endsAt: "02:00", endsNextDay: true, capacity: 1, isActive: true }], exceptions: [] }
  });
  const fullDay = buildBookingService({ ...base,
    hours: [{ weekday: 0, opensAt: "00:00", closesAt: "00:00", isClosed: false }],
    availability: { blocks: [{ _id: "full-day", serviceId: "service-1", weekday: 0, startsAt: "00:00", endsAt: "00:00", endsNextDay: true, capacity: 1, isActive: true }], exceptions: [] }
  });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2027-11-07", slotIntervalMinutes: 30 };
  for (const bookingService of [previousCarry, fullDay]) {
    assert.equal((await bookingService.listBookingSlots(request)).some((slot) => slot.startAt === "2027-11-07T05:30:00.000Z"), true);
  }
  const repeatedDay = { tenant: { _id: "tenant-1" },
    location: { _id: "location-1", timezone: "America/New_York" }, service,
    scheduledStartAt: new Date("2027-11-07T04:00:00.000Z"),
    scheduledEndAt: new Date("2027-11-08T05:00:00.000Z") };
  await assert.doesNotReject(fullDay.assertServiceScheduleAvailability(repeatedDay));
  await assert.rejects(fullDay.assertServiceScheduleAvailability({ ...repeatedDay,
    scheduledEndAt: new Date("2027-11-08T05:30:00.000Z") }), (error) => error.statusCode === 409);
});

test("weekly availability checks the full date span of long bookings", async () => {
  const hours = Array.from({ length: 7 }, (_, weekday) =>
    ({ weekday, opensAt: "00:00", closesAt: "00:00", isClosed: false }));
  const base = { hours, serviceOverride: { durationMinutes: 120, allowBookingQuantity: true,
    bookingQuantityMin: 1, bookingQuantityMax: 24 } };
  const short = buildBookingService({ ...base, availability: { blocks: [
    { _id: "short", serviceId: null, weekday: 1, startsAt: "22:00", endsAt: "02:00",
      endsNextDay: true, capacity: 1, isActive: true }
  ], exceptions: [] } });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
    date: "2026-07-06", bookingQuantity: 13, slotIntervalMinutes: 30 };
  const startAt = "2026-07-06T14:00:00.000Z";
  assert.equal((await short.listBookingSlots(request)).some((slot) => slot.startAt === startAt), false);
  const composed = await short.evaluateComposedBookingSlots({ ...request,
    items: [{ serviceSlug: "consultation", bookingQuantity: 13 }], executionMode: "parallel" });
  assert.equal(composed.slots.some((slot) => slot.startAt === startAt), false);
  const schedule = { tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "Asia/Manila" },
    service, scheduledStartAt: new Date(startAt), scheduledEndAt: new Date("2026-07-07T16:00:00.000Z") };
  await assert.rejects(short.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
  await assert.rejects(short.listGroupFundedCandidateSlots({ ...request, durationMinutes: 26 * 60 }),
  (error) => error.statusCode === 400);
  const storeOnlyCandidates = await short.listGroupFundedCandidateSlots({ ...request, durationMinutes: 24 * 60 });
  assert.equal(storeOnlyCandidates.some((slot) => slot.startAt === "2026-07-05T16:00:00.000Z"), true);

  const broad = buildBookingService({ ...base, availability: { blocks: [
    { _id: "broad", serviceId: null, weekday: 1, startsAt: "00:00", endsAt: "23:00",
      endsNextDay: true, capacity: 1, isActive: true }
  ], exceptions: [] } });
  const broadStart = "2026-07-05T16:00:00.000Z";
  const longRequest = { ...request, bookingQuantity: 23 };
  assert.equal((await broad.listBookingSlots(longRequest)).some((slot) => slot.startAt === broadStart), true);
  const broadSchedule = { ...schedule, scheduledStartAt: new Date(broadStart),
    scheduledEndAt: new Date("2026-07-07T14:00:00.000Z") };
  await assert.doesNotReject(broad.assertServiceScheduleAvailability(broadSchedule));
  await assert.doesNotReject(broad.assertServiceScheduleAvailability({ ...broadSchedule,
    scheduledEndAt: new Date("2026-07-07T15:00:00.000Z") }));
  await assert.rejects(broad.assertServiceScheduleAvailability({ ...broadSchedule,
    scheduledEndAt: new Date("2026-07-07T15:30:00.000Z") }), (error) => error.statusCode === 409);

  const fullDay = buildBookingService({ ...base, availability: { blocks: [
    { _id: "full", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "09:00",
      endsNextDay: true, capacity: 1, isActive: true }
  ], exceptions: [] } });
  const fullDayStart = new Date("2026-07-06T01:00:00.000Z");
  await assert.doesNotReject(fullDay.assertServiceScheduleAvailability({ ...schedule,
    scheduledStartAt: fullDayStart, scheduledEndAt: new Date("2026-07-07T01:00:00.000Z") }));
  await assert.rejects(fullDay.assertServiceScheduleAvailability({ ...schedule,
    scheduledStartAt: fullDayStart, scheduledEndAt: new Date("2026-07-07T03:00:00.000Z") }),
  (error) => error.statusCode === 409);
});

test("fall split store hours keep both repeated closures closed in slots and final admission", async () => {
  const bookingService = buildBookingService({
    locationOverride: { timezone: "America/New_York" }, serviceOverride: { durationMinutes: 30 },
    availability: { blocks: [], exceptions: [] },
    hours: [
      { weekday: 0, opensAt: "00:00", closesAt: "01:30", isClosed: false },
      { weekday: 0, opensAt: "01:45", closesAt: "04:00", isClosed: false }
    ]
  });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2027-11-07", slotIntervalMinutes: 15 };
  const starts = (await bookingService.listBookingSlots(request)).map((slot) => slot.startAt);
  assert.equal(starts.includes("2027-11-07T05:00:00.000Z"), true);
  assert.equal(starts.includes("2027-11-07T05:15:00.000Z"), false);
  assert.equal(starts.includes("2027-11-07T06:15:00.000Z"), false);
  const funded = await bookingService.listGroupFundedCandidateSlots({ ...request, durationMinutes: 60 });
  assert.equal(funded.some((slot) => slot.startAt === "2027-11-07T05:00:00.000Z"), false);
  assert.equal(funded.some((slot) => slot.startAt === "2027-11-07T06:00:00.000Z"), false);
  const schedule = {
    tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "America/New_York" }, service,
    scheduledStartAt: new Date("2027-11-07T05:15:00.000Z"), scheduledEndAt: new Date("2027-11-07T05:45:00.000Z")
  };
  await assert.rejects(bookingService.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
});

test("spring nonexistent close boundary preserves earlier open slots and final admission", async () => {
  const bookingService = buildBookingService({
    locationOverride: { timezone: "America/New_York" }, serviceOverride: { durationMinutes: 30 },
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 0, opensAt: "00:00", closesAt: "02:30", isClosed: false }]
  });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2027-03-14", slotIntervalMinutes: 30 };
  const starts = (await bookingService.listBookingSlots(request)).map((slot) => slot.startAt);
  assert.equal(starts.includes("2027-03-14T05:00:00.000Z"), true);
  assert.equal(starts.includes("2027-03-14T05:30:00.000Z"), true);
  assert.equal(starts.includes("2027-03-14T06:30:00.000Z"), true);
  const funded = await bookingService.listGroupFundedCandidateSlots({ ...request, durationMinutes: 30 });
  assert.equal(funded.some((slot) => slot.startAt === "2027-03-14T05:00:00.000Z"), true);
  assert.equal(funded.some((slot) => slot.startAt === "2027-03-14T06:30:00.000Z"), true);
  const schedule = {
    tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "America/New_York" }, service,
    scheduledStartAt: new Date("2027-03-14T05:00:00.000Z"), scheduledEndAt: new Date("2027-03-14T05:30:00.000Z")
  };
  await assert.doesNotReject(bookingService.assertServiceScheduleAvailability(schedule));
});

test("adjacent weekday windows continue through midnight, while a real midnight gap stays closed", async () => {
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06", slotIntervalMinutes: 30 };
  const base = { serviceOverride: { durationMinutes: 90 }, availability: { blocks: [], exceptions: [] } };
  const continuousHours = [
    { weekday: 1, opensAt: "22:00", closesAt: "00:00", isClosed: false },
    { weekday: 2, opensAt: "00:00", closesAt: "02:00", isClosed: false }
  ];
  const continuous = buildBookingService({ ...base, hours: continuousHours });
  const gap = buildBookingService({ ...base, hours: [
    { weekday: 1, opensAt: "22:00", closesAt: "00:00", isClosed: false },
    { weekday: 2, opensAt: "00:30", closesAt: "02:00", isClosed: false }
  ] });
  const laterGap = buildBookingService({ ...base, hours: [
    { weekday: 1, opensAt: "22:00", closesAt: "00:00", isClosed: false },
    { weekday: 2, opensAt: "00:00", closesAt: "00:30", isClosed: false },
    { weekday: 2, opensAt: "01:00", closesAt: "02:00", isClosed: false }
  ] });
  const seam = "2026-07-06T15:30:00.000Z";
  const hourVisit = buildBookingService({ serviceOverride: { durationMinutes: 60 }, availability: base.availability, hours: continuousHours });
  assert.equal((await hourVisit.listBookingSlots(request)).some((slot) => slot.startAt === seam && slot.endAt === "2026-07-06T16:30:00.000Z"), true);
  assert.equal((await continuous.listBookingSlots(request)).some((slot) => slot.startAt === seam), true);
  assert.equal((await gap.listBookingSlots(request)).some((slot) => slot.startAt === seam), false);
  assert.equal((await laterGap.listBookingSlots(request)).some((slot) => slot.startAt === seam), false);
  const funded = await continuous.listGroupFundedCandidateSlots({ tenantSlug: "demo", locationSlug: "main", date: request.date, durationMinutes: 90 });
  assert.equal(funded.filter((slot) => slot.startAt === seam).length, 1);
  const tenant = { _id: "tenant-1" };
  const location = { _id: "location-1", timezone: "Asia/Manila" };
  const scheduledStartAt = new Date(seam);
  const scheduledEndAt = new Date(scheduledStartAt.getTime() + 90 * 60 * 1000);
  await assert.doesNotReject(continuous.assertServiceScheduleAvailability({ tenant, location, service, scheduledStartAt, scheduledEndAt }));
  await assert.rejects(laterGap.assertServiceScheduleAvailability({ tenant, location, service, scheduledStartAt, scheduledEndAt }),
    (error) => error.statusCode === 409);
});

test("overnight hours continue into an adjacent next-day window but stop at a later gap", async () => {
  const base = { serviceOverride: { durationMinutes: 180 }, availability: { blocks: [], exceptions: [] } };
  const overnight = { weekday: 1, opensAt: "22:00", closesAt: "02:00", isClosed: false };
  const adjacent = buildBookingService({ ...base, hours: [overnight,
    { weekday: 2, opensAt: "02:00", closesAt: "04:00", isClosed: false }
  ] });
  const gap = buildBookingService({ ...base, hours: [overnight,
    { weekday: 2, opensAt: "02:30", closesAt: "04:00", isClosed: false }
  ] });
  const request = { tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", slotIntervalMinutes: 30 };
  const seam = "2026-07-06T15:30:00.000Z";
  assert.equal((await adjacent.listBookingSlots({ ...request, serviceSlug: "consultation" })).some((slot) => slot.startAt === seam), true);
  assert.equal((await gap.listBookingSlots({ ...request, serviceSlug: "consultation" })).some((slot) => slot.startAt === seam), false);
  assert.equal((await adjacent.evaluateComposedBookingSlots({ ...request, items: [{ serviceSlug: "consultation" }], executionMode: "parallel" })).slots.some((slot) => slot.startAt === seam), true);
  assert.equal((await gap.evaluateComposedBookingSlots({ ...request, items: [{ serviceSlug: "consultation" }], executionMode: "parallel" })).slots.some((slot) => slot.startAt === seam), false);
  const funded = await adjacent.listGroupFundedCandidateSlots({ ...request, durationMinutes: 180 });
  assert.equal(funded.filter((slot) => slot.startAt === seam).length, 1);
  const scheduledStartAt = new Date(seam);
  const scheduledEndAt = new Date(scheduledStartAt.getTime() + 180 * 60 * 1000);
  const schedule = { tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "Asia/Manila" }, service, scheduledStartAt, scheduledEndAt };
  await assert.doesNotReject(adjacent.assertServiceScheduleAvailability(schedule));
  await assert.rejects(gap.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
});

test("a next-day unavailable exception blocks a continuous overnight slot and final decision", async () => {
  const hours = [
    { weekday: 1, opensAt: "22:00", closesAt: "00:00", isClosed: false },
    { weekday: 2, opensAt: "00:00", closesAt: "02:00", isClosed: false }
  ];
  const block = { _id: "overnight", serviceId: null, weekday: 1, startsAt: "22:00", endsAt: "02:00", endsNextDay: true, capacity: 1, isActive: true };
  const closed = buildBookingService({ hours, availability: { blocks: [block], exceptions: [
    { exceptionDate: "2026-07-07", isAvailable: false }
  ] } });
  const open = buildBookingService({ hours, availability: { blocks: [block], exceptions: [] } });
  const closesLater = buildBookingService({ hours, availability: { blocks: [block], exceptions: [
    { exceptionDate: "2026-07-07", startsAt: "01:00", endsAt: "02:00", isAvailable: false }
  ] } });
  const closesBeforeMidnight = buildBookingService({ hours, availability: { blocks: [block], exceptions: [
    { exceptionDate: "2026-07-06", startsAt: "23:45", endsAt: "23:59", isAvailable: false }
  ] } });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06", slotIntervalMinutes: 30 };
  const seam = "2026-07-06T15:30:00.000Z";
  assert.equal((await open.listBookingSlots(request)).some((slot) => slot.startAt === seam), true);
  assert.equal((await closed.listBookingSlots(request)).some((slot) => slot.startAt === seam), false);
  assert.equal((await closesLater.listBookingSlots(request)).some((slot) => slot.startAt === seam), true);
  const scheduledStartAt = new Date(seam);
  const schedule = {
    tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "Asia/Manila" }, service,
    scheduledStartAt, scheduledEndAt: new Date(scheduledStartAt.getTime() + 60 * 60 * 1000)
  };
  await assert.doesNotReject(open.assertServiceScheduleAvailability(schedule));
  await assert.rejects(closed.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
  const untilMidnight = { ...schedule, scheduledEndAt: new Date("2026-07-06T16:00:00.000Z") };
  await assert.doesNotReject(closed.assertServiceScheduleAvailability(untilMidnight));
  await assert.rejects(closesBeforeMidnight.assertServiceScheduleAvailability(untilMidnight), (error) => error.statusCode === 409);
});

test("a closure on an intermediate occupied date blocks long slots and final admission", async () => {
  const hours = Array.from({ length: 7 }, (_, weekday) =>
    ({ weekday, opensAt: "09:00", closesAt: "09:00", isClosed: false }));
  const base = { hours, serviceOverride: { durationMinutes: 120, allowBookingQuantity: true,
    bookingQuantityMin: 1, bookingQuantityMax: 24 } };
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
    date: "2026-07-05", bookingQuantity: 24, slotIntervalMinutes: 30 };
  const startAt = "2026-07-05T01:00:00.000Z";
  const schedule = { tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "Asia/Manila" },
    service, scheduledStartAt: new Date(startAt), scheduledEndAt: new Date("2026-07-07T01:00:00.000Z") };
  const open = buildBookingService({ ...base, availability: { blocks: [], exceptions: [] } });
  assert.equal((await open.listBookingSlots(request)).some((slot) => slot.startAt === startAt), true);
  await assert.doesNotReject(open.assertServiceScheduleAvailability(schedule));
  for (const exception of [
    { exceptionDate: "2026-07-06", isAvailable: false },
    { exceptionDate: "2026-07-06", startsAt: "12:00", endsAt: "12:30", isAvailable: false },
    { exceptionDate: "2026-07-06", startsAt: "23:00", endsAt: "01:00", isAvailable: false }
  ]) {
    const closed = buildBookingService({ ...base, availability: { blocks: [], exceptions: [exception] } });
    assert.equal((await closed.listBookingSlots(request)).some((slot) => slot.startAt === startAt), false);
    await assert.rejects(closed.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
  }
  const endsBeforeClosure = buildBookingService({ ...base, availability: { blocks: [], exceptions: [
    { exceptionDate: "2026-07-07", startsAt: "09:00", endsAt: "09:30", isAvailable: false }
  ] } });
  await assert.doesNotReject(endsBeforeClosure.assertServiceScheduleAvailability(schedule));
  const availableOnlyAtStart = buildBookingService({ ...base, availability: { blocks: [
    { _id: "unrelated", serviceId: null, weekday: 0, startsAt: "12:00", endsAt: "13:00", isActive: true }
  ], exceptions: [{ exceptionDate: "2026-07-05", isAvailable: true }] } });
  await assert.rejects(availableOnlyAtStart.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
});

test("a short availability block or available exception cannot admit a booking past its midnight boundary", async () => {
  const hours = [{ weekday: 1, opensAt: "22:00", closesAt: "02:00", isClosed: false }];
  const shortRule = { startsAt: "22:00", endsAt: "23:30", capacity: 1 };
  const fullRule = { _id: "full", serviceId: null, weekday: 1, startsAt: "22:00", endsAt: "02:00", endsNextDay: true, capacity: 1, isActive: true };
  const shortBlock = buildBookingService({ hours, serviceOverride: { durationMinutes: 120 }, availability: { blocks: [
    { ...shortRule, _id: "short", serviceId: null, weekday: 1, isActive: true }
  ], exceptions: [] } });
  const shortException = buildBookingService({ hours, serviceOverride: { durationMinutes: 120 }, availability: { blocks: [
    { ...fullRule, weekday: 2 }
  ], exceptions: [{ ...shortRule, exceptionDate: "2026-07-06", isAvailable: true }] } });
  const fullBlock = buildBookingService({ hours, serviceOverride: { durationMinutes: 120 }, availability: { blocks: [fullRule], exceptions: [] } });
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06", slotIntervalMinutes: 30 };
  const startAt = "2026-07-06T14:00:00.000Z";
  assert.equal((await fullBlock.listBookingSlots(request)).some((slot) => slot.startAt === startAt), true);
  assert.equal((await shortBlock.listBookingSlots(request)).some((slot) => slot.startAt === startAt), false);
  assert.equal((await shortException.listBookingSlots(request)).some((slot) => slot.startAt === startAt), false);
  const schedule = {
    tenant: { _id: "tenant-1" }, location: { _id: "location-1", timezone: "Asia/Manila" }, service,
    scheduledStartAt: new Date(startAt), scheduledEndAt: new Date("2026-07-06T16:00:00.000Z")
  };
  await assert.doesNotReject(fullBlock.assertServiceScheduleAvailability(schedule));
  await assert.rejects(shortBlock.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
  await assert.rejects(shortException.assertServiceScheduleAvailability(schedule), (error) => error.statusCode === 409);
});

test("unconfigured store hours do not create open fallback slots", async () => {
  const bookingService = buildBookingService({ availability: { blocks: [], exceptions: [] }, hours: [] });
  assert.deepEqual(await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06" }), []);
});

test("slot generation reads store hours once for the request, including weekly availability", async () => {
  let reads = 0;
  const bookingService = buildBookingService({
    availability: { blocks: [{ _id: "all", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "17:00", capacity: 1, isActive: true }], exceptions: [] },
    listHoursByLocationId: async () => { reads += 1; return [{ weekday: 1, opensAt: "09:00", closesAt: "17:00", isClosed: false }]; }
  });
  const slots = await bookingService.listBookingSlots({ tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06" });
  assert.ok(slots.length > 1);
  assert.equal(reads, 1);
});

test("adjacent store windows are continuous, while a true split gap rejects crossing bookings", async () => {
  const availability = { blocks: [{ _id: "all", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "17:00", capacity: 1, isActive: true }], exceptions: [] };
  const request = { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06", slotIntervalMinutes: 30 };
  const adjacent = buildBookingService({ availability, hours: [
    { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
    { weekday: 1, opensAt: "12:00", closesAt: "17:00", isClosed: false }
  ] });
  const split = buildBookingService({ availability, hours: [
    { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
    { weekday: 1, opensAt: "13:00", closesAt: "17:00", isClosed: false }
  ] });
  assert.equal((await adjacent.listBookingSlots(request)).some((slot) => slot.startAt === "2026-07-06T03:30:00.000Z"), true);
  assert.equal((await split.listBookingSlots(request)).some((slot) => slot.startAt === "2026-07-06T03:30:00.000Z"), false);
});

test("final booking creation rechecks a split gap after a previously verified contact", async () => {
  let writes = 0;
  const bookingService = buildBookingService({
    availability: { blocks: [{ _id: "all", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "17:00", capacity: 1, isActive: true }], exceptions: [] },
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
      { weekday: 1, opensAt: "13:00", closesAt: "17:00", isClosed: false }
    ],
    createBooking: async () => { writes += 1; return { _id: "booking-1" }; },
    getVerifiedBookingPayload: async () => ({
      otpId: "otp-1", contactVerifiedAt: "2026-07-06T00:30:00.000Z", contactVerificationChannel: "email",
      payload: {
        tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
        scheduledStartAt: "2026-07-06T03:30:00.000Z", customerName: "Customer One",
        customerEmail: "customer@example.com", customerPhone: "09171234567", notifyBySms: false, notes: ""
      }
    })
  });
  await assert.rejects(bookingService.createCustomerBooking({
    user: { _id: "user-1", email: "customer@example.com", name: "Customer One" },
    body: {
      tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
      scheduledStartAt: "2026-07-06T03:30:00.000Z", bookingQuantity: 1,
      customerName: "Customer One", customerEmail: "customer@example.com",
      customerPhone: "09171234567", bookingVerificationToken: "verified"
    }
  }), (error) => error.statusCode === 409 && /business hours/i.test(error.message));
  assert.equal(writes, 0);
});

test("sequential composed services cross adjacent windows but not a split gap", async () => {
  const shave = { _id: "service-2", tenantId: "tenant-1", name: "Shave", slug: "shave", durationMinutes: 60, allowBookingQuantity: false, isActive: true };
  const availability = { blocks: [{ _id: "all", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "17:00", capacity: 2, isActive: true }], exceptions: [] };
  const request = { tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", executionMode: "sequential", slotIntervalMinutes: 30,
    items: [{ serviceSlug: "consultation" }, { serviceSlug: "shave" }] };
  const adjacent = buildBookingService({ servicesBySlug: { shave }, availability, hours: [
    { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
    { weekday: 1, opensAt: "12:00", closesAt: "17:00", isClosed: false }
  ] });
  const split = buildBookingService({ servicesBySlug: { shave }, availability, hours: [
    { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
    { weekday: 1, opensAt: "13:00", closesAt: "17:00", isClosed: false }
  ] });
  assert.equal((await adjacent.evaluateComposedBookingSlots(request)).slots.some((slot) => slot.startAt === "2026-07-06T03:00:00.000Z"), true);
  assert.equal((await split.evaluateComposedBookingSlots(request)).slots.some((slot) => slot.startAt === "2026-07-06T03:00:00.000Z"), false);
});

test("group-funded candidate slots include every split window and omit gaps", async () => {
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
      { weekday: 1, opensAt: "13:00", closesAt: "17:00", isClosed: false }
    ]
  });
  const slots = await bookingService.listGroupFundedCandidateSlots({ tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", durationMinutes: 60 });
  assert.equal(slots.some((slot) => slot.startAt === "2026-07-06T03:00:00.000Z"), true);
  assert.equal(slots.some((slot) => slot.startAt === "2026-07-06T04:00:00.000Z"), false);
  assert.equal(slots.some((slot) => slot.startAt === "2026-07-06T05:00:00.000Z"), true);
});

test("group-funded adjacent windows have one seam candidate and previous overnight carry", async () => {
  const adjacent = buildBookingService({ availability: { blocks: [], exceptions: [] }, hours: [
    { weekday: 1, opensAt: "09:00", closesAt: "12:00", isClosed: false },
    { weekday: 1, opensAt: "12:00", closesAt: "17:00", isClosed: false }
  ] });
  const monday = await adjacent.listGroupFundedCandidateSlots({ tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", durationMinutes: 60 });
  assert.equal(monday.filter((slot) => slot.startAt === "2026-07-06T04:00:00.000Z").length, 1);
  assert.equal(monday.some((slot) => slot.startAt === "2026-07-06T03:30:00.000Z"), true);
  const overnight = buildBookingService({ availability: { blocks: [], exceptions: [] }, hours: [
    { weekday: 1, opensAt: "22:00", closesAt: "02:00", isClosed: false }
  ] });
  const tuesday = await overnight.listGroupFundedCandidateSlots({ tenantSlug: "demo", locationSlug: "main", date: "2026-07-07", durationMinutes: 60 });
  assert.deepEqual(tuesday.map((slot) => slot.startAt), [
    "2026-07-06T16:00:00.000Z", "2026-07-06T16:30:00.000Z", "2026-07-06T17:00:00.000Z"
  ]);
});

test("real PostgreSQL hours edit is rechecked before booking write without changing a confirmed booking", {
  skip: !process.env.RESOURCE_LEDGER_TEST_DATABASE_URL
}, async () => {
  const databaseUrl = process.env.RESOURCE_LEDGER_TEST_DATABASE_URL;
  const parsed = new URL(databaseUrl);
  assert.equal(parsed.hostname, "127.0.0.1");
  assert.equal(parsed.pathname, "/getprio_test");
  const { Pool } = require("pg");
  const schema = `booking_hours_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 3 });
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE users (id TEXT PRIMARY KEY, deletion_requested_at TIMESTAMPTZ);
      CREATE TABLE store_hours (id BIGSERIAL PRIMARY KEY, location_id TEXT, weekday INTEGER,
        opens_at TIME, closes_at TIME, is_closed BOOLEAN, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE bookings (id BIGSERIAL PRIMARY KEY, status TEXT, starts_at TIMESTAMPTZ);
      INSERT INTO users(id) VALUES ('user-1');
      INSERT INTO bookings(status,starts_at) VALUES ('confirmed','2026-07-06T01:00:00Z');
      INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed) VALUES ('location-1',1,'09:00','17:00',FALSE)`);
    const { loadModuleWithMocks } = require("./helpers/loadModuleWithMocks.cjs");
    const repository = loadModuleWithMocks(require.resolve("../src/repositories/storeLocations.js"), { "../config/db": { pool } });
    let writes = 0;
    const bookingService = buildBookingService({
      availability: { blocks: [{ _id: "all", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "17:00", capacity: 1, isActive: true }], exceptions: [] },
      listHoursByLocationId: repository.listHoursByLocationId,
      getVerifiedBookingPayload: async () => ({
        otpId: "otp-1", contactVerifiedAt: "2026-07-06T00:30:00Z", contactVerificationChannel: "email",
        payload: { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T03:30:00.000Z", customerName: "Customer One",
          customerEmail: "customer@example.com", customerPhone: "09171234567", notifyBySms: false, notes: "" }
      }),
      scopedTransaction: async (options, callback) => {
        await pool.query("DELETE FROM store_hours WHERE location_id='location-1'");
        await pool.query(`INSERT INTO store_hours(location_id,weekday,opens_at,closes_at,is_closed) VALUES
          ('location-1',1,'09:00','12:00',FALSE),('location-1',1,'13:00','17:00',FALSE)`);
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          assert.equal(await options.authorize(client, options), true);
          const result = await callback(client, {});
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      },
      createBooking: async () => { writes += 1; return { _id: "new-booking" }; }
    });
    await assert.rejects(bookingService.createCustomerBooking({
      user: { _id: "user-1", email: "customer@example.com", name: "Customer One" },
      body: { tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
        scheduledStartAt: "2026-07-06T03:30:00.000Z", bookingQuantity: 1,
        customerName: "Customer One", customerEmail: "customer@example.com",
        customerPhone: "09171234567", bookingVerificationToken: "verified" }
    }), (error) => error.statusCode === 409 && /business hours/i.test(error.message));
    assert.equal(writes, 0);
    assert.deepEqual((await pool.query("SELECT status,starts_at::text FROM bookings")).rows.map((row) => row.status), ["confirmed"]);
    const funded = await bookingService.listGroupFundedCandidateSlots({ tenantSlug: "demo", locationSlug: "main", date: "2026-07-06", durationMinutes: 60 });
    assert.equal(funded.some((slot) => slot.startAt === "2026-07-06T04:00:00.000Z"), false);
    assert.equal(funded.some((slot) => slot.startAt === "2026-07-06T05:00:00.000Z"), true);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("group-funded candidate slots use branch business hours and omit a short overnight remainder", async () => {
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    hours: [{ weekday: 1, opensAt: "22:00", closesAt: "01:00", isClosed: false }]
  });

  const slots = await bookingService.listGroupFundedCandidateSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    date: "2026-07-06"
  });

  assert.equal(slots[0].startAt, "2026-07-06T14:00:00.000Z");
  assert.equal(slots.at(-1).startAt, "2026-07-06T16:00:00.000Z");
});

test("booking slots include both dates of an overnight weekly availability rule", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-overnight",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "07:00",
          endsAt: "02:00",
          endsNextDay: true,
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    }
  });

  const mondaySlots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });
  const tuesdaySlots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-07"
  });

  assert.equal(mondaySlots.at(-1).startAt, "2026-07-06T17:00:00.000Z");
  assert.deepEqual(tuesdaySlots.map((slot) => slot.startAt), [
    "2026-07-06T16:00:00.000Z",
    "2026-07-06T17:00:00.000Z"
  ]);
});

test("booking slots omit past slot starts", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "17:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2020-07-06"
  });

  assert.deepEqual(slots, []);
});

test("retired group-funded capacity holds no longer affect booking slots", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [{ _id: "block-1", serviceId: "service-1", weekday: 1, startsAt: "09:00", endsAt: "10:00", capacity: 1, isActive: true }],
      exceptions: []
    },
    countOverlappingActiveCapacityHolds: async () => 1
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation", date: "2026-07-06", includeGroupFundedHolds: true
  });

  assert.equal(slots[0].isAvailable, true);
});

test("group-funded service eligibility checks every half-hour branch candidate", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [{
        _id: "block-1",
        serviceId: "service-1",
        weekday: 1,
        startsAt: "07:00",
        endsAt: "02:00",
        endsNextDay: true,
        capacity: 1,
        isActive: true
      }],
      exceptions: []
    },
    serviceOverride: { allowBookingQuantity: true }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06",
    bookingQuantity: 4,
    includeGroupFundedHolds: true,
    slotIntervalMinutes: 30
  });

  assert.ok(slots.some((slot) => slot.startAt === "2026-07-06T14:00:00.000Z"));
});

test("booking slots subtract active overlapping booking capacity", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "10:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async (_tenantId, options) =>
      options.startsAt === "2026-07-06T01:00:00.000Z" ? 1 : 0
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });

  assert.equal(slots.length, 1);
  assert.equal(slots[0].remainingCapacity, 0);
  assert.equal(slots[0].isAvailable, false);
  assert.equal(slots[0].disabledReason, "capacity_full");
});

test("booking slots count different-duration service overlaps for branch-wide capacity", async () => {
  const capacityChecks = [];
  const existingStart = new Date("2026-07-06T02:00:00.000Z");
  const existingEnd = new Date("2026-07-06T02:30:00.000Z");
  const bookingService = buildBookingService({
    serviceOverride: {
      durationMinutes: 90,
      bookingCapacityScope: "location"
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: null,
          weekday: 1,
          startsAt: "09:00",
          endsAt: "12:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async (_tenantId, options) => {
      capacityChecks.push(options);
      if (options.serviceId === null) {
        const candidateStart = new Date(options.startsAt);
        const candidateEnd = new Date(options.endsAt);
        return candidateStart < existingEnd && candidateEnd > existingStart ? 1 : 0;
      }

      return 0;
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });

  assert.deepEqual(
    slots.map((slot) => [slot.startAt, slot.endAt, slot.isAvailable, slot.remainingCapacity]),
    [
      ["2026-07-06T01:00:00.000Z", "2026-07-06T02:30:00.000Z", false, 0],
      ["2026-07-06T02:30:00.000Z", "2026-07-06T04:00:00.000Z", true, 1]
    ]
  );
  assert.equal(capacityChecks.every((options) => options.serviceId === null), true);
});

test("booking slots keep service-specific court capacity isolated from other services", async () => {
  const capacityChecks = [];
  const existingStart = new Date("2026-07-10T05:00:00.000Z");
  const existingEnd = new Date("2026-07-10T08:00:00.000Z");
  const bookingService = buildBookingService({
    serviceOverride: {
      durationMinutes: 60,
      bookingCapacityScope: "service"
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 5,
          startsAt: "13:00",
          endsAt: "16:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async (_tenantId, options) => {
      capacityChecks.push(options);
      return 0;
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-10"
  });

  assert.deepEqual(
    slots.map((slot) => [slot.startAt, slot.endAt, slot.isAvailable, slot.remainingCapacity]),
    [
      ["2026-07-10T05:00:00.000Z", "2026-07-10T06:00:00.000Z", true, 1],
      ["2026-07-10T06:00:00.000Z", "2026-07-10T07:00:00.000Z", true, 1],
      ["2026-07-10T07:00:00.000Z", "2026-07-10T08:00:00.000Z", true, 1]
    ]
  );
  assert.equal(capacityChecks.every((options) => options.serviceId === "service-1"), true);
});

test("booking slots treat all-service availability blocks as shared branch capacity", async () => {
  const capacityChecks = [];
  const existingStart = new Date("2026-07-07T05:00:00.000Z");
  const existingEnd = new Date("2026-07-07T06:00:00.000Z");
  const bookingService = buildBookingService({
    serviceOverride: {
      durationMinutes: 30,
      bookingCapacityScope: "service"
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: null,
          weekday: 2,
          startsAt: "13:00",
          endsAt: "15:00",
          capacity: 2,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async (_tenantId, options) => {
      capacityChecks.push(options);
      const candidateStart = new Date(options.startsAt);
      const candidateEnd = new Date(options.endsAt);
      return candidateStart < existingEnd && candidateEnd > existingStart ? 1 : 0;
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-07"
  });

  assert.deepEqual(
    slots.slice(0, 3).map((slot) => [slot.startAt, slot.endAt, slot.remainingCapacity]),
    [
      ["2026-07-07T05:00:00.000Z", "2026-07-07T05:30:00.000Z", 1],
      ["2026-07-07T05:30:00.000Z", "2026-07-07T06:00:00.000Z", 1],
      ["2026-07-07T06:00:00.000Z", "2026-07-07T06:30:00.000Z", 2]
    ]
  );
  assert.equal(capacityChecks.every((options) => options.serviceId === null), true);
});

test("service capacity acts as the floor for all-service availability", async () => {
  const bookingService = buildBookingService({
    locationServiceOverride: {
      capacity: 5
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: null,
          weekday: 2,
          startsAt: "13:00",
          endsAt: "14:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async () => 0
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-07"
  });

  assert.equal(slots[0].remainingCapacity, 5);
});

test("booking slots keep same-service capacity isolated by default", async () => {
  const capacityChecks = [];
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "10:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async (_tenantId, options) => {
      capacityChecks.push(options);
      return 0;
    }
  });

  const slots = await bookingService.listBookingSlots({
    tenantSlug: "demo",
    locationSlug: "main",
    serviceSlug: "consultation",
    date: "2026-07-06"
  });

  assert.equal(slots.length, 1);
  assert.equal(capacityChecks[0].serviceId, "service-1");
});

test("customer booking creation rejects a selected slot when active bookings fill capacity", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "10:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async () => 1,
    createBooking: async () => {
      throw new Error("createBooking should not be called");
    }
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerBooking({
        user: {
          _id: "user-1",
          name: "Customer One",
          email: "customer@example.com",
          phone: "09171234567"
        },
        body: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingVerificationToken: "verified-token"
        }
      }),
    (error) => error.statusCode === 409 && /slot is no longer available/i.test(error.message)
  );
});

test("customer booking creation rejects branch-wide overlaps from other services", async () => {
  const capacityChecks = [];
  const bookingService = buildBookingService({
    serviceOverride: {
      durationMinutes: 90,
      bookingCapacityScope: "location"
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: null,
          weekday: 1,
          startsAt: "09:00",
          endsAt: "12:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async (_tenantId, options) => {
      capacityChecks.push(options);
      return 1;
    },
    createBooking: async () => {
      throw new Error("createBooking should not be called");
    }
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerBooking({
        user: {
          id: "customer-1",
          name: "Customer One",
          email: "customer@example.com",
          phone: "09171234567"
        },
        body: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingVerificationToken: "verified-token"
        }
      }),
    (error) => error.statusCode === 409 && /slot is no longer available/i.test(error.message)
  );
  assert.equal(capacityChecks[0].serviceId, null);
  assert.equal(capacityChecks[0].startsAt, "2026-07-06T01:00:00.000Z");
  assert.equal(capacityChecks[0].endsAt, "2026-07-06T02:30:00.000Z");
});

test("customer booking creation blocks manual-payment service when branch QR is inactive", async () => {
  const bookingService = buildBookingService({
    serviceOverride: {
      manualPaymentRequired: true
    },
    locationOverride: {
      paymentQrActive: false,
      paymentMethodLabel: "",
      paymentAccountDisplayName: "",
      paymentQrImageUrl: ""
    },
    availability: {
      blocks: [],
      exceptions: []
    },
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "10:00", isClosed: false }
    ],
    createBooking: async () => {
      throw new Error("createBooking should not be called");
    }
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerBooking({
        user: {
          _id: "user-1",
          name: "Customer One",
          email: "customer@example.com",
          phone: "09171234567"
        },
        body: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingVerificationToken: "verified-token"
        }
      }),
    (error) => error.statusCode === 409 && /manual payment is not available/i.test(error.message)
  );
});

test("customer booking creation stores quantity and reserves the multiplied service duration", async () => {
  let capturedBooking = null;
  const bookingService = buildBookingService({
    serviceOverride: {
      allowBookingQuantity: true,
      bookingQuantityLabel: "Hours"
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "12:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    getVerifiedBookingPayload: async () => ({
      otpId: "booking-otp-1",
      contactVerifiedAt: "2026-07-06T00:30:00.000Z",
      contactVerificationChannel: "email",
      payload: {
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: "2026-07-06T01:00:00.000Z",
        bookingQuantity: 2,
        customerName: "Customer One",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567",
        notifyBySms: false,
        notes: ""
      }
    }),
    createBooking: async (data) => {
      capturedBooking = data;
      return { ...data, _id: "booking-1", reference: "BKG-TEST", notifyBySms: false };
    }
  });

  await bookingService.createCustomerBooking({
    user: {
      _id: "user-1",
      name: "Customer One",
      email: "customer@example.com",
      phone: "09171234567"
    },
    body: {
      tenantSlug: "demo",
      locationSlug: "main",
      serviceSlug: "consultation",
      scheduledStartAt: "2026-07-06T01:00:00.000Z",
      bookingQuantity: 2,
      bookingVerificationToken: "verified-token"
    }
  });

  assert.equal(capturedBooking.bookingQuantity, 2);
  assert.equal(capturedBooking.scheduledStartAt, "2026-07-06T01:00:00.000Z");
  assert.equal(capturedBooking.scheduledEndAt, "2026-07-06T03:00:00.000Z");
  assert.ok(capturedBooking.pendingExpiresAt);
  const pendingExpiresInMinutes = Math.round((new Date(capturedBooking.pendingExpiresAt).getTime() - Date.now()) / 60_000);
  assert.equal(pendingExpiresInMinutes, 15);
});

test("customer booking creation persists a sequential composed timeline from the shared plan", async () => {
  let capturedBooking = null;
  const emails = [];
  const shave = {
    _id: "service-2", tenantId: "tenant-1", name: "Shave", slug: "shave",
    durationMinutes: 30, allowBookingQuantity: false, isActive: true
  };
  const bookingService = buildBookingService({
    sendEmail: async (email) => emails.push(email),
    servicesBySlug: { shave },
    availability: {
      blocks: [{ _id: "all", serviceId: null, weekday: 1, startsAt: "09:00", endsAt: "12:00", capacity: 2, isActive: true }],
      exceptions: []
    },
    getVerifiedBookingPayload: async () => ({
      otpId: "booking-otp-1", contactVerifiedAt: "2026-07-06T00:30:00.000Z", contactVerificationChannel: "email",
      payload: {
        tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
        scheduledStartAt: "2026-07-06T01:00:00.000Z", bookingQuantity: 1, executionMode: "sequential",
        bundleItems: [{ serviceSlug: "consultation", bookingQuantity: 1 }, { serviceSlug: "shave", bookingQuantity: 1 }],
        customerName: "Customer One", customerEmail: "customer@example.com", customerPhone: "09171234567", notifyBySms: false, notes: ""
      }
    }),
    createBooking: async (data) => {
      capturedBooking = data;
      return { ...data, _id: "booking-1", reference: "BKG-TEST", notifyBySms: false };
    }
  });

  await bookingService.createCustomerBooking({
    user: { _id: "user-1", name: "Customer One", email: "customer@example.com", phone: "09171234567" },
    body: {
      tenantSlug: "demo", locationSlug: "main", serviceSlug: "consultation",
      scheduledStartAt: "2026-07-06T01:00:00.000Z", executionMode: "sequential",
      bundleItems: [{ serviceSlug: "consultation", bookingQuantity: 1 }, { serviceSlug: "shave", bookingQuantity: 1 }],
      bookingVerificationToken: "verified-token"
    }
  });

  assert.equal(capturedBooking.executionMode, "sequential");
  assert.equal(emails.length, 1);
  for (const body of [emails[0].html, emails[0].text]) {
    assert.match(body, /Consultation/);
    assert.match(body, /Shave/);
    assert.match(body, /Quantity: 1/);
  }
  assert.equal(capturedBooking.serviceId, "service-1");
  assert.equal(capturedBooking.scheduledEndAt, "2026-07-06T02:30:00.000Z");
  assert.deepEqual(capturedBooking.bundleItems.map((item) => [item.serviceSlug, item.scheduledStartAt, item.scheduledEndAt]), [
    ["consultation", "2026-07-06T01:00:00.000Z", "2026-07-06T02:00:00.000Z"],
    ["shave", "2026-07-06T02:00:00.000Z", "2026-07-06T02:30:00.000Z"]
  ]);
});

test("customer booking creation rejects quantity when the service does not allow units", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "12:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    }
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerBooking({
        user: {
          _id: "user-1",
          name: "Customer One",
          email: "customer@example.com",
          phone: "09171234567"
        },
        body: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingQuantity: 2,
          bookingVerificationToken: "verified-token"
        }
      }),
    (error) => error.statusCode === 400 && /does not allow booking multiple units/i.test(error.message)
  );
});

test("customer booking creation requires verified booking contact evidence", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [],
      exceptions: []
    },
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "10:00", isClosed: false }
    ]
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerBooking({
        user: {
          _id: "user-1",
          name: "Customer One",
          email: "customer@example.com",
          phone: "09171234567"
        },
        body: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z"
        }
      }),
    (error) => error.statusCode === 400 && /verification is required/i.test(error.message)
  );
});

test("customer booking creation requires paid SMS fee when SMS alerts are enabled and fee applies", async () => {
  const bookingService = buildBookingService({
    availability: {
      blocks: [],
      exceptions: []
    },
    hours: [
      { weekday: 1, opensAt: "09:00", closesAt: "10:00", isClosed: false }
    ],
    getVerifiedBookingPayload: async () => ({
      otpId: "booking-otp-1",
      contactVerifiedAt: "2026-07-06T00:30:00.000Z",
      contactVerificationChannel: "sms",
      payload: {
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: "2026-07-06T01:00:00.000Z",
        customerName: "Customer One",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567",
        notifyBySms: true,
        notes: ""
      }
    }),
    getBookingSmsFeeForTenant: async () => ({ enabled: true, amountCents: 5000, currency: "PHP", displayAmount: "PHP 50.00", planSlug: "economical" }),
    shouldChargeBookingSmsFee: () => true,
    assertPaidBookingSmsPayment: async () => {
      const error = new Error("Paid SMS alert payment is required before creating this booking.");
      error.statusCode = 409;
      throw error;
    }
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerBooking({
        user: {
          _id: "user-1",
          name: "Customer One",
          email: "customer@example.com",
          phone: "09171234567"
        },
        body: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingVerificationToken: "verified-token"
        }
      }),
    (error) => error.statusCode === 409 && /paid sms alert payment/i.test(error.message)
  );
});

test("vendor reschedule clears linked ticket and check-in state", async () => {
  const updates = [];
  const bookingService = buildBookingService({
    findBookingById: async () => ({
      _id: "booking-1",
      tenantId: "tenant-1",
      locationId: "location-1",
      locationSlug: "main",
      serviceId: "service-1",
      serviceSlug: "consultation",
      bookingQuantity: 1,
      status: "confirmed",
      scheduledStartAt: "2026-07-06T01:00:00.000Z",
      scheduledEndAt: "2026-07-06T02:00:00.000Z"
    }),
    updateBooking: async (_id, data) => {
      updates.push(data);
      return { _id: "booking-1", reference: "BKG-1" };
    },
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "12:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    }
  });

  await bookingService.rescheduleVendorBooking({
    tenant,
    user: { _id: "vendor-1" },
    bookingId: "booking-1",
    scheduledStartAt: "2026-07-06T03:00:00.000Z"
  });

  assert.equal(updates.length, 1);
  assert.equal(updates[0].status, "rescheduled");
  assert.equal(updates[0].queueTicketId, null);
  assert.equal(updates[0].checkedInAt, null);
  assert.equal(updates[0].checkedInByUserId, null);
});

test("vendor reschedule slots exclude the current booking from capacity", async () => {
  const capacityChecks = [];
  const bookingService = buildBookingService({
    findBookingById: async () => ({
      _id: "booking-1",
      tenantId: "tenant-1",
      locationSlug: "main",
      serviceId: "service-1",
      serviceSlug: "consultation",
      bookingQuantity: 1,
      status: "confirmed",
      scheduledStartAt: "2026-07-06T01:00:00.000Z",
      scheduledEndAt: "2026-07-06T02:00:00.000Z"
    }),
    availability: {
      blocks: [
        {
          _id: "block-1",
          serviceId: "service-1",
          weekday: 1,
          startsAt: "09:00",
          endsAt: "10:00",
          capacity: 1,
          isActive: true
        }
      ],
      exceptions: []
    },
    countOverlappingActiveBookings: async (_tenantId, options) => {
      capacityChecks.push(options);
      return 0;
    }
  });

  const slots = await bookingService.listVendorBookingRescheduleSlots({
    tenant,
    bookingId: "booking-1",
    date: "2026-07-06"
  });

  assert.equal(slots.length, 1);
  assert.equal(capacityChecks[0].excludeBookingId, "booking-1");
  assert.equal(capacityChecks[0].serviceId, "service-1");
});

function buildVendorBooking(overrides = {}) {
  const scheduledStartAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const scheduledEndAt = new Date(Date.now() + 55 * 60 * 1000).toISOString();

  return {
    _id: "booking-1",
    reference: "BKG-CHECKIN",
    tenantId: tenant._id,
    tenantName: tenant.name,
    tenantSlug: tenant.slug,
    locationId: location._id,
    locationName: location.name,
    locationSlug: location.slug,
    serviceId: service._id,
    serviceName: service.name,
    serviceSlug: service.slug,
    serviceManualPaymentRequired: false,
    customerUserId: "customer-1",
    customerName: "Customer One",
    customerEmail: "customer@example.com",
    customerPhone: "09171234567",
    scheduledStartAt,
    scheduledEndAt,
    status: "confirmed",
    notes: "",
    paymentReference: "",
    paymentStatus: "unpaid",
    paymentProofObjectKey: "",
    paymentProofFileName: "",
    paymentProofContentType: "",
    paymentProofSizeBytes: null,
    paymentProofUploadedAt: null,
    paymentVerifiedAt: null,
    paymentVerifiedByUserId: null,
    paymentRejectedAt: null,
    paymentRejectedByUserId: null,
    paymentRejectionReason: "",
    notifyByEmail: true,
    notifyBySms: true,
    queueTicketId: null,
    checkedInAt: null,
    checkedInByUserId: null,
    noShowAt: null,
    noShowByUserId: null,
    createdAt: scheduledStartAt,
    updatedAt: scheduledStartAt,
    ...overrides
  };
}

test("vendor check-in creates a checked-in booking queue ticket and links it once", async () => {
  const previousDateNow = Date.now;
  Date.now = () => Date.parse("2026-07-06T01:05:00.000Z");
  try {
    const calls = {
      ticketPayload: null,
      updatedBooking: null,
      intakeChecked: false,
      snapshotPublished: false
    };
    const booking = buildVendorBooking();
    const bookingService = buildBookingService({
      availability: { blocks: [], exceptions: [] },
      findBookingById: async () => booking,
      updateBooking: async (_bookingId, data) => {
        calls.updatedBooking = data;
        return {
          ...booking,
          ...data,
          queueTicketNumber: "D001",
          queueTicketLookupCode: "LOOKUP1",
          queueTicketStatus: "waiting"
        };
      },
      assertQueueIntakeOpen: async () => {
        calls.intakeChecked = true;
      },
      createTicketForTenantInTransaction: async (_client, payload) => {
        calls.ticketPayload = payload;
        return {
          _id: "ticket-1",
          ticketNumber: "D001",
          lookupCode: "LOOKUP1",
          status: "waiting"
        };
      },
      publishSnapshot: async () => {
        calls.snapshotPublished = true;
        return {};
      }
    });

    const result = await bookingService.checkInVendorBooking({
      tenant,
      location,
      bookingId: "booking-1",
      user: { _id: "vendor-user-1" },
      overrideWindow: true,
      overrideReason: "Unit test override"
    });

    assert.equal(calls.intakeChecked, true);
    assert.equal(calls.snapshotPublished, true);
    assert.equal(calls.ticketPayload.servicePriorityBand, "checked_in_booking");
    assert.equal(calls.ticketPayload.notifyByEmail, true);
    assert.equal(calls.ticketPayload.notifyBySms, true);
    assert.equal(calls.ticketPayload.userId, "customer-1");
    assert.equal(calls.updatedBooking.queueTicketId, "ticket-1");
    assert.equal(calls.updatedBooking.checkedInByUserId, "vendor-user-1");
    assert.equal(result.ticket.ticketNumber, "D001");
    assert.equal(result.booking.linkedTicket, undefined);
  } finally {
    Date.now = previousDateNow;
  }
});

test('check-in uses the database clock at the exact early boundary despite application clock skew',async()=>{
  const prior=Date.now;Date.now=()=>Date.parse('2026-07-06T01:30:00.000Z');
  try{
    let databaseTime='2026-07-06T00:44:59.999Z',updated=null;
    const booking=buildVendorBooking({scheduledStartAt:'2026-07-06T01:00:00.000Z',scheduledEndAt:'2026-07-06T02:00:00.000Z'});
    const service=buildBookingService({availability:{blocks:[],exceptions:[]},checkInClock:()=>new Date(databaseTime),findBookingById:async()=>booking,
      updateBooking:async(_id,data)=>{updated=data;return{...booking,...data};}});
    const options={tenant,location,bookingId:'booking-1',user:{_id:'vendor-user-1'}};
    await assert.rejects(service.checkInVendorBooking(options),{statusCode:409});
    assert.equal(updated,null);
    databaseTime='2026-07-06T00:45:00.000Z';
    await service.checkInVendorBooking(options);
    assert.equal(updated.checkedInAt,databaseTime);
  }finally{Date.now=prior;}
});

test("vendor check-in rejects duplicate linked bookings", async () => {
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => buildVendorBooking({
      queueTicketId: "ticket-1",
      checkedInAt: new Date().toISOString()
    })
  });

  await assert.rejects(
    () =>
      bookingService.checkInVendorBooking({
        tenant,
        location,
        bookingId: "booking-1",
        user: { _id: "vendor-user-1" }
      }),
    (error) => error.statusCode === 409 && /already been checked in/i.test(error.message)
  );
});

test("vendor check-in requires late override outside the check-in window", async () => {
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => buildVendorBooking({
      scheduledStartAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
      scheduledEndAt: new Date(Date.now() + 30 * 60 * 1000).toISOString()
    })
  });

  await assert.rejects(
    () =>
      bookingService.checkInVendorBooking({
        tenant,
        location,
        bookingId: "booking-1",
        user: { _id: "vendor-user-1" },
        overrideWindow: false
      }),
    (error) => error.statusCode === 409 && /late check-in override/i.test(error.message)
  );
});

test("check-in window stays at fifteen minutes around the scheduled time", async () => {
  const bookingService = buildBookingService({});
  const windowState = bookingService._getCheckInWindowState({
    scheduledStartAt: "2026-07-05T06:00:00.000Z",
    serviceManualPaymentRequired: true,
    locationTimezone: "Asia/Manila"
  }, new Date("2026-07-05T05:44:00.000Z"));

  assert.equal(windowState.isTooEarly, true);
  assert.equal(windowState.isLate, false);
  assert.equal(windowState.isWithinWindow, false);
});

test("vendor no-show cancels late confirmed booking and records actor", async () => {
  const booking = buildVendorBooking({
    scheduledStartAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    scheduledEndAt: new Date(Date.now() + 30 * 60 * 1000).toISOString()
  });
  let updatedBooking;
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => booking,
    updateBooking: async (_bookingId, data) => {
      updatedBooking = data;
      return { ...booking, ...data };
    }
  });

  const result = await bookingService.markVendorBookingNoShow({
    tenant,
    location,
    bookingId: "booking-1",
    user: { _id: "vendor-user-1" }
  });

  assert.equal(updatedBooking.status, "canceled");
  assert.equal(updatedBooking.noShowByUserId, "vendor-user-1");
  assert.equal(result.status, "canceled");
});

test("vendor payment verification marks submitted proof as paid with actor audit", async () => {
  const booking = buildVendorBooking({
    status: "pending",
    paymentStatus: "pending",
    paymentProofObjectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg"
  });
  let updatedBooking;
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => booking,
    updateBooking: async (_bookingId, data) => {
      updatedBooking = data;
      return { ...booking, ...data };
    }
  });

  const result = await bookingService.verifyVendorBookingPayment({
    tenant,
    bookingId: "booking-1",
    user: { _id: "vendor-user-1" }
  });

  assert.equal(updatedBooking.paymentStatus, "paid");
  assert.equal(updatedBooking.paymentVerifiedByUserId, "vendor-user-1");
  assert.equal(updatedBooking.paymentRejectedAt, null);
  assert.equal(result.paymentStatus, "paid");
});

test("vendor payment verification sends a customer payment-verified push", async () => {
  const booking = buildVendorBooking({
    status: "pending",
    paymentStatus: "pending",
    paymentProofObjectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg"
  });
  const pushedActions = [];
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => booking,
    updateBooking: async (_bookingId, data) => ({ ...booking, ...data }),
    pushNotificationService: {
      notifyVendorBookingIntake: async () => ({}),
      notifyVendorPaymentProofReview: async () => ({}),
      notifyCustomerBookingUpdate: async ({ action }) => {
        pushedActions.push(action);
        return { attempted: 1, sent: 1 };
      }
    }
  });

  await bookingService.verifyVendorBookingPayment({
    tenant,
    bookingId: "booking-1",
    user: { _id: "vendor-user-1" }
  });

  assert.deepEqual(pushedActions, ["payment_verified"]);
});

test("pending booking expiration sends customer push notifications", async () => {
  const expiredBooking = buildVendorBooking({
    status: "canceled",
    expiredAt: "2026-07-03T02:00:00.000Z"
  });
  const pushedActions = [];
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    expirePendingBookings: async () => ["booking-1"],
    listPendingBookingExpiryScopes: async () => [{tenantId:expiredBooking.tenantId,locationId:expiredBooking.locationId}],
    findBookingById: async () => expiredBooking,
    pushNotificationService: {
      notifyVendorBookingIntake: async () => ({}),
      notifyVendorPaymentProofReview: async () => ({}),
      notifyCustomerBookingUpdate: async ({ action }) => {
        pushedActions.push(action);
        return { attempted: 1, sent: 1 };
      }
    }
  });

  const expired = await bookingService.expirePendingBookingsForTenant("tenant-1");

  assert.deepEqual(expired, ["booking-1"]);
  assert.deepEqual(pushedActions, ["pending_expired"]);
});

test("check-in reminder scan sends opening and closing customer pushes once", async () => {
  const marked = [];
  const pushedActions = [];
  const windowBooking = buildVendorBooking({ _id: "booking-window" });
  const closingBooking = buildVendorBooking({ _id: "booking-closing" });
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    listBookingsForCheckInReminder: async ({ type }) =>
      type === "closing" ? [closingBooking] : [windowBooking],
    markBookingCheckInReminderSent: async (bookingId, type) => {
      marked.push([bookingId, type]);
    },
    pushNotificationService: {
      notifyVendorBookingIntake: async () => ({}),
      notifyVendorPaymentProofReview: async () => ({}),
      notifyCustomerBookingUpdate: async ({ action }) => {
        pushedActions.push(action);
        return { attempted: 1, sent: 1 };
      }
    }
  });

  await bookingService.notifyDueCheckInReminderBookings({ tenantId: "tenant-1" });

  assert.deepEqual(pushedActions, ["check_in_window_open", "check_in_closing"]);
  assert.deepEqual(marked, [
    ["booking-window", "window"],
    ["booking-closing", "closing"]
  ]);
});

test("customer payment proof submission notifies vendor reviewers when enabled", async () => {
  const notifications = [];
  const booking = buildVendorBooking({
    customerUserId: "customer-1",
    status: "pending",
    serviceManualPaymentRequired: true,
    paymentStatus: "unpaid",
    paymentProofObjectKey: ""
  });
  const updatedBooking = {
    ...booking,
    paymentReference: "REF-123",
    paymentStatus: "pending",
    paymentProofObjectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg",
    paymentProofFileName: "proof.jpg",
    paymentProofContentType: "image/jpeg",
    paymentProofSizeBytes: 1024,
    paymentProofUploadedAt: "2026-07-03T02:00:00.000Z"
  };
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => booking,
    updateBooking: async () => updatedBooking,
    pushNotificationService: {
      notifyVendorBookingIntake: async () => ({}),
      notifyVendorPaymentProofReview: async (input) => {
        notifications.push(input);
        return { attempted: 1, sent: 1 };
      },
      notifyCustomerBookingUpdate: async () => ({})
    }
  });

  const result = await bookingService.submitCustomerPaymentProof({
    user: { _id: "customer-1" },
    bookingId: "booking-1",
    body: {
      paymentReference: "REF-123",
      objectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg",
      fileName: "proof.jpg",
      contentType: "image/jpeg",
      sizeBytes: 1024
    }
  });

  assert.equal(result.paymentStatus, "pending");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].tenant._id, "tenant-1");
  assert.equal(notifications[0].booking._id, "booking-1");
});

test("vendor payment rejection cancels booking and requires customer-visible reason", async () => {
  const booking = buildVendorBooking({
    status: "pending",
    paymentStatus: "pending",
    paymentProofObjectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg"
  });
  let updatedBooking;
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => booking,
    updateBooking: async (_bookingId, data) => {
      updatedBooking = data;
      return { ...booking, ...data };
    }
  });

  await assert.rejects(
    () =>
      bookingService.rejectVendorBookingPayment({
        tenant,
        bookingId: "booking-1",
        user: { _id: "vendor-user-1" },
        reason: ""
      }),
    (error) => error.statusCode === 400 && /rejection reason/i.test(error.message)
  );

  const result = await bookingService.rejectVendorBookingPayment({
    tenant,
    bookingId: "booking-1",
    user: { _id: "vendor-user-1" },
    reason: "Reference number does not match the receipt."
  });

  assert.equal(updatedBooking.status, "canceled");
  assert.equal(updatedBooking.paymentStatus, "failed");
  assert.equal(updatedBooking.paymentRejectedByUserId, "vendor-user-1");
  assert.equal(updatedBooking.paymentRejectionReason, "Reference number does not match the receipt.");
  assert.equal(result.status, "canceled");
});

test("vendor cannot confirm booking while submitted payment proof is awaiting verification", async () => {
  const bookingService = buildBookingService({
    availability: { blocks: [], exceptions: [] },
    findBookingById: async () => buildVendorBooking({
      status: "pending",
      paymentStatus: "pending",
      paymentProofObjectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg"
    })
  });

  await assert.rejects(
    () =>
      bookingService.updateVendorBookingStatus({
        tenant,
        user: { _id: "vendor-1" },
        bookingId: "booking-1",
        status: "confirmed"
      }),
    (error) => error.statusCode === 409 && /verified before/i.test(error.message)
  );
});

test("booking payment proof helpers require ownership and accept submission payloads", async () => {
  const bookingService = buildBookingService({
    findBookingById: async (bookingId) =>
      bookingId === "booking-1"
        ? {
            _id: "booking-1",
            customerUserId: "user-1",
            tenantId: "tenant-1",
            locationId: "location-1",
            serviceManualPaymentRequired: true,
            locationPaymentQrActive: true,
            status: "pending",
            customerEmail: "customer@example.com",
            customerPhone: "09171234567",
            tenantName: "Demo Tenant",
            reference: "BKG-TEST"
          }
        : null,
    updateBooking: async (_bookingId, data) => ({
      _id: "booking-1",
      customerUserId: "user-1",
      tenantId: "tenant-1",
      locationId: "location-1",
      serviceManualPaymentRequired: true,
      locationPaymentQrActive: true,
      status: "pending",
      customerEmail: "customer@example.com",
      customerPhone: "09171234567",
      tenantName: "Demo Tenant",
      reference: "BKG-TEST",
      ...data
    })
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerPaymentProofUpload({
        user: { _id: "user-2" },
        bookingId: "booking-1",
        body: { fileName: "proof.png", contentType: "image/png", sizeBytes: 10 }
      }),
    (error) => error.statusCode === 404
  );

  const upload = await bookingService.createCustomerPaymentProofUpload({
    user: { _id: "user-1" },
    bookingId: "booking-1",
    body: { fileName: "proof.png", contentType: "image/png", sizeBytes: 10 }
  });
  assert.equal(upload.proof.fileName, "proof.png");

  const submitted = await bookingService.submitCustomerPaymentProof({
    user: { _id: "user-1" },
    bookingId: "booking-1",
    body: {
      paymentReference: "GCASH-123",
      objectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.png",
      fileName: "proof.png",
      contentType: "image/png",
      sizeBytes: 10
    }
  });
  assert.equal(submitted.paymentReference, "GCASH-123");
  assert.equal(submitted.paymentStatus, "pending");
});

test("booking payment proof helpers reject services that do not require manual payment", async () => {
  const bookingService = buildBookingService({
    findBookingById: async () => ({
      _id: "booking-1",
      customerUserId: "user-1",
      tenantId: "tenant-1",
      locationId: "location-1",
      serviceManualPaymentRequired: false,
      locationPaymentQrActive: true,
      status: "pending",
      customerEmail: "customer@example.com",
      customerPhone: "09171234567",
      tenantName: "Demo Tenant",
      reference: "BKG-TEST"
    })
  });

  await assert.rejects(
    () =>
      bookingService.createCustomerPaymentProofUpload({
        user: { _id: "user-1" },
        bookingId: "booking-1",
        body: { fileName: "proof.png", contentType: "image/png", sizeBytes: 10 }
      }),
    (error) => error.statusCode === 409
  );
});

test("booking payment proof helpers reject group-funded bookings", async () => {
  const bookingService = buildBookingService({
    findBookingById: async () => ({
      _id: "booking-1",
      customerUserId: "user-1",
      tenantId: "tenant-1",
      locationId: "location-1",
      serviceManualPaymentRequired: true,
      locationPaymentQrActive: true,
      status: "confirmed",
      bookingPaymentSource: "group_funded",
      groupFundedBookingId: "campaign-1",
      customerEmail: "customer@example.com",
      customerPhone: "09171234567",
      tenantName: "Demo Tenant",
      reference: "BKG-TEST"
    })
  });

  await assert.rejects(
    () =>
      bookingService.submitCustomerPaymentProof({
        user: { _id: "user-1" },
        bookingId: "booking-1",
        body: {
          paymentReference: "GCASH-123",
          objectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.png",
          fileName: "proof.png",
          contentType: "image/png",
          sizeBytes: 10
        }
      }),
    (error) => error.statusCode === 409 && /group-funded/i.test(error.message)
  );
});

test("booking outcome sends retain bundle details and event context in HTML and plain text", async () => {
  for (const event of ['payment_rejected', 'cancelled', 'no_show']) {
    const emails = [];
    const booking = buildVendorBooking({
      customerUserId: 'customer-1', status: event === 'payment_rejected' ? 'pending' : 'confirmed',
      paymentStatus: 'pending', paymentProofObjectKey: 'proof.jpg',
      scheduledStartAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      scheduledEndAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      bundleItems: [{ serviceName: 'Haircut', bookingQuantity: 1 }, { serviceName: 'Cut & Shave', bookingQuantity: 2 }]
    });
    const service = buildBookingService({
      findBookingById: async () => booking,
      updateBooking: async (_id, data) => ({ ...booking, ...data }),
      sendEmail: async (email) => emails.push(email)
    });
    if (event === 'payment_rejected') await service.rejectVendorBookingPayment({ tenant, bookingId: booking._id, user: { _id: 'vendor-1' }, reason: 'Receipt does not match.' });
    if (event === 'cancelled') await service.cancelCustomerBooking({ user: { _id: 'customer-1' }, bookingId: booking._id });
    if (event === 'no_show') await service.markVendorBookingNoShow({ tenant, location, bookingId: booking._id, user: { _id: 'vendor-1' } });
    assert.equal(emails.length, 1, event);
    assert.equal(emails[0].purpose, `booking_${event}`);
    assert.equal(emails[0].to, booking.customerEmail);
    assert.match(emails[0].html, /Cut &amp; Shave/);
    assert.match(emails[0].text, /Cut & Shave/);
    for (const body of [emails[0].html, emails[0].text]) {
      for (const expected of ['Haircut', 'Quantity: 2', booking.reference, 'Ends at', 'Payment status']) assert.ok(body.includes(expected), `${event}: ${expected}`);
      if (event === 'payment_rejected') assert.ok(body.includes('Receipt does not match.'));
      if (event === 'no_show') assert.ok(body.includes('no-show'));
      assert.ok(!body.includes('getprio-booking-confirmation-compact'));
      assert.ok(!body.includes('proof.jpg'));
    }
  }
});

test("composed catalog loading drains sibling reads before propagating a database failure", async () => {
  let finishSibling;
  const sibling = new Promise(resolve => { finishSibling = resolve; });
  let siblingRequested = false;
  const servicesBySlug = {};
  const failedQuery = Promise.reject(new Error("Catalog query failed"));
  Object.defineProperty(servicesBySlug, "consultation", { get: () => failedQuery });
  Object.defineProperty(servicesBySlug, "other", { get: () => { siblingRequested = true; return sibling; } });
  const bookingService = buildBookingService({ servicesBySlug, availability: { blocks: [], exceptions: [] } });
  let completed = false;
  const result = bookingService.createComposedBookingPlan({ tenant, location,
    items: [{ serviceSlug: "consultation" }, { serviceSlug: "other" }], executionMode: "parallel"
  }).then(() => { completed = true; }, error => { completed = true; return error; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(siblingRequested, true);
  assert.equal(completed, false, "the transaction owner must not regain control while a sibling query is pending");
  finishSibling({ ...service, _id: "other", slug: "other" });
  assert.match((await result).message, /Catalog query failed/);
});

test("booking slots enforce configured duration unit bounds including fixed quantities", async () => {
  const service = buildBookingService({serviceOverride:{allowBookingQuantity:true,bookingQuantityMin:2,bookingQuantityMax:4},availability:{blocks:[],exceptions:[]}});
  const request = {tenantSlug:"demo",locationSlug:"main",serviceSlug:"consultation",date:"2026-07-06"};
  for (const quantity of [1,5]) {
    await assert.rejects(service.listBookingSlots({...request,bookingQuantity:quantity}), {statusCode:400,message:"This service requires between 2 and 4 duration units."});
  }
  for (const quantity of [2,4]) await service.listBookingSlots({...request,bookingQuantity:quantity});
  const fixed = buildBookingService({serviceOverride:{allowBookingQuantity:true,bookingQuantityMin:3,bookingQuantityMax:3},availability:{blocks:[],exceptions:[]}});
  await fixed.listBookingSlots({...request,bookingQuantity:3});
  await assert.rejects(fixed.listBookingSlots({...request,bookingQuantity:2}),{statusCode:400});
});

test("composed plans validate every new item but retain frozen existing quantities", async () => {
  const bookingService = buildBookingService({serviceOverride:{allowBookingQuantity:true,bookingQuantityMin:2,bookingQuantityMax:4}});
  const request = {tenant,location,items:[{serviceSlug:"consultation",bookingQuantity:1}],executionMode:"sequential"};
  await assert.rejects(bookingService.createComposedBookingPlan(request),{statusCode:400});
  const frozen = await bookingService.createComposedBookingPlan({...request,existingBooking:{serviceId:"service-1",scheduledStartAt:"2026-07-06T01:00:00.000Z",scheduledEndAt:"2026-07-06T02:00:00.000Z"}});
  assert.equal(frozen.items[0].bookingQuantity,1);
  assert.equal(frozen.items[0].durationMinutes,60);
});

test('vendor guest creation confirms once, remains unpaid and never claims contact verification', async (t) => {
  const v4 = require('../src/services/bookingSelectionServiceV4');
  const reservation = require('../src/services/bookingResourceReservationService');
  const admission = require('../src/services/resourceBookingPriceAdmission');
  let receipt = null;
  let receiptHash;
  let createdData;
  let creates = 0;
  let allowances = 0;
  let snapshots = 0;
  const serviceOverride = { priceAmountCents: 100 };
  const locationServiceOverride = { priceAmountCents: 125 };
  t.mock.method(v4, 'enabled', () => false);
  t.mock.method(v4, 'readReceipt', async (_client, _scope, _actor, _key, hash) => {
    if (receipt && hash !== receiptHash) throw Object.assign(new Error('Request key already used.'), { statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' });
    return receipt;
  });
  t.mock.method(v4, 'writeReceipt', async (_client, _scope, _actor, _key, hash, result) => { receipt = result; receiptHash = hash; });
  t.mock.method(admission, 'assertLegacyAllowed', async () => {});
  t.mock.method(reservation, 'reserveCreatedBooking', async () => {});
  t.mock.method(reservation, 'assertBookingReservationCurrent', async () => {});
  const bookingService = buildBookingService({
    serviceOverride,
    locationServiceOverride,
    availability: { blocks: [{ _id: 'all', serviceId: null, weekday: 1, startsAt: '09:00', endsAt: '12:00', capacity: 2, isActive: true }], exceptions: [] },
    createBooking: async (data) => { creates++; createdData = data; return { ...data, _id: 'booking-1', reference: 'BKG-TEST', status: 'pending', paymentStatus: 'unpaid' }; },
    updateBooking: async (_id, data) => ({ ...createdData, _id: 'booking-1', reference: 'BKG-TEST', status: data.status, paymentStatus: 'unpaid' }),
    consumeAllowance: async () => { allowances++; },
    publishSnapshot: async () => { snapshots++; }
  });
  const input = { tenant, location, user: { _id: 'user-1' }, operationKey: 'phone-1', body: {
    serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest', customerPhone: '09171234567'
  } };
  input.body.reviewedQuote = await bookingService.quoteVendorGuestBooking({ tenant, location, body: input.body });
  assert.equal(input.body.reviewedQuote.totalCents, 125);
  locationServiceOverride.priceAmountCents = 200;
  await assert.rejects(bookingService.createVendorGuestBooking(input), { statusCode: 409, code: 'BOOKING_PRICE_CHANGED' });
  locationServiceOverride.priceAmountCents = 125;
  await assert.rejects(bookingService.createVendorGuestBooking({ ...input, body: { ...input.body,
    reviewedQuote: { ...input.body.reviewedQuote, totalCents: input.body.reviewedQuote.totalCents + 1 } } }),
  { statusCode: 409, code: 'BOOKING_PRICE_CHANGED' });
  assert.equal(creates, 0);
  const booking = await bookingService.createVendorGuestBooking(input);
  const replay = await bookingService.createVendorGuestBooking(input);
  await assert.rejects(bookingService.createVendorGuestBooking({ ...input, body: { ...input.body, customerName: 'Different guest' } }),
    { statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(booking.status, 'confirmed');
  assert.equal(booking.paymentStatus, 'unpaid');
  assert.equal(replay._id, booking._id);
  assert.equal(creates, 1);
  assert.equal(allowances, 1);
  assert.equal(snapshots, 1);
  assert.equal(createdData.customerUserId, null);
  assert.equal(createdData.customerEmail, null);
  assert.equal(createdData.bundleItems[0].priceAmountCents, 125);
  assert.equal(createdData.contactVerifiedAt, null);
  assert.equal(createdData.contactVerificationChannel, null);
  assert.equal(createdData.notifyByEmail, false);
  assert.equal(createdData.notifyBySms, false);
});

test('vendor guest creation rejects a location from a different tenant under the transaction lock', async () => {
  let created = false;
  const bookingService = buildBookingService({
    locationOverride: { tenantId: 'another-tenant' },
    createBooking: async () => { created = true; }
  });
  await assert.rejects(bookingService.createVendorGuestBooking({
    tenant, location, user: { _id: 'user-1' }, operationKey: 'phone-denied',
    body: { serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest' }
  }), { statusCode: 403 });
  assert.equal(created, false);
});

test('legacy guest booking with an advance-payment service bundle stays pending', async (t) => {
  const v4 = require('../src/services/bookingSelectionServiceV4');
  const reservations = require('../src/services/bookingResourceReservationService');
  const admission = require('../src/services/resourceBookingPriceAdmission');
  const paymentLocation = {
    ...location, paymentQrActive: true, paymentMethodLabel: 'GCash',
    paymentAccountDisplayName: 'Demo', paymentQrImageUrl: '/qr.png'
  };
  t.mock.method(v4, 'enabled', () => false);
  t.mock.method(v4, 'readReceipt', async () => null);
  t.mock.method(v4, 'writeReceipt', async () => {});
  t.mock.method(admission, 'assertLegacyAllowed', async () => {});
  t.mock.method(reservations, 'reserveCreatedBooking', async () => {});
  t.mock.method(reservations, 'assertBookingReservationCurrent', async () => {});
  let saved;
  const bookingService = buildBookingService({
    locationOverride: paymentLocation,
    serviceOverride: { manualPaymentRequired: true },
    servicesBySlug: { massage: { ...service, _id: 'service-2', slug: 'massage', manualPaymentRequired: true } },
    availability: { blocks: [{ _id: 'all', serviceId: null, weekday: 1, startsAt: '09:00', endsAt: '12:00', capacity: 2, isActive: true }], exceptions: [] },
    createBooking: async data => { saved = { ...data, _id: 'booking-1', status: 'pending' }; return saved; },
    updateBooking: async (_id, data) => (saved = { ...saved, ...data })
  });
  const body = {
    serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z',
    customerName: 'Guest', bundleItems: [{ serviceSlug: 'consultation' }, { serviceSlug: 'massage' }]
  };
  const reviewedQuote = await bookingService.quoteVendorGuestBooking({ tenant, location: paymentLocation, body });
  assert.equal(reviewedQuote.paymentRequired, true);
  assert.equal(reviewedQuote.lines.length, 2);
  const booking = await bookingService.createVendorGuestBooking({
    tenant, location: paymentLocation, user: { _id: 'user-1' }, operationKey: 'guest-with-deposit',
    body: { ...body, reviewedQuote }
  });
  assert.equal(booking.status, 'pending');
  assert.equal(booking.paymentStatus, 'pending');
});

test('vendor guest creation persists advance-payment V4 selections pending without confirming', async (t) => {
  const v4 = require('../src/services/bookingSelectionServiceV4');
  const reservations = require('../src/services/bookingResourceReservationService');
  const price = { contractVersion: 4, totalCents: 200, lines: [{ serviceId: 'service-1', amountCents: 200 }] };
  const paymentLocation = {
    ...location, paymentQrActive: true, paymentMethodLabel: 'GCash',
    paymentAccountDisplayName: 'Demo', paymentQrImageUrl: '/qr.png'
  };
  t.mock.method(v4, 'assertEnabled', () => {});
  t.mock.method(v4, 'assertReady', async () => {});
  t.mock.method(v4, 'readReceipt', async () => null);
  t.mock.method(v4, 'capturePlan', async () => ({
    paymentRequired: true,
    captured: {
      serviceSelections: [{ serviceId: 'service-1', serviceSelectionId: 'root' }],
      items: [{ serviceSelectionId: 'root', selectionKind: 'resource', durationMinutes: 60 }]
    }
  }));
  t.mock.method(v4, 'quote', async () => price);
  t.mock.method(v4, 'persist', async (_client, _booking, selection) => assert.equal(selection.paymentRequired, true));
  t.mock.method(v4, 'confirm', async () => assert.fail('Unpaid booking was confirmed.'));
  t.mock.method(v4, 'writeReceipt', async (_client, _scope, _actor, _key, _hash, result) => assert.equal(result.booking.status, 'pending'));
  t.mock.method(reservations, 'assertBookingReservationCurrent', async () => {});
  let pending;
  const bookingService = buildBookingService({
    locationOverride: paymentLocation,
    createBooking: async data => { pending = { ...data, _id: 'booking-1', status: 'pending' }; return pending; },
    updateBooking: async (_id, data) => ({ ...pending, ...data })
  });
  const body = { selectionContractVersion: 4, serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest' };
  const scope = { tenantId: tenant._id, locationId: location._id };
  await assert.rejects(bookingService.quoteVendorGuestResourceBooking({ scope, location, body }), { statusCode: 409 });
  const reviewedQuote = await bookingService.quoteVendorGuestResourceBooking({ scope, location: paymentLocation, body });
  assert.deepEqual(reviewedQuote, { ...price, paymentRequired: true });
  const booking = await bookingService.createVendorGuestBooking({
    tenant, location: paymentLocation, user: { _id: 'user-1' }, operationKey: 'phone-payment',
    body: { ...body, reviewedQuote }
  });
  assert.equal(booking.status, 'pending');
  assert.equal(booking.paymentStatus, 'pending');
  assert.equal(booking.pendingExpiresAt, '2026-07-05T00:15:00.000Z');
});

test('vendor guest proof attachment preserves pending status and uses server upload metadata', async (t) => {
  const reservations = require('../src/services/bookingResourceReservationService');
  t.mock.method(reservations, 'assertBookingReservationCurrent', async () => {});
  const objectKey = 'payment-proofs/tenants/tenant-1/bookings/booking-1/proof.png';
  let current = {
    _id: 'booking-1', tenantId: tenant._id, locationId: location._id, status: 'pending',
    customerUserId: null, serviceManualPaymentRequired: true, paymentStatus: 'pending',
    pendingExpiresAt: '2026-07-05T00:15:00.000Z'
  };
  let uploads = 0;
  const bookingService = buildBookingService({
    findBookingById: async () => current,
    updateBooking: async (_id, data) => (current = { ...current, ...data }),
    uploadPaymentProof: async ({ vendorGuest, fileBuffer }) => {
      uploads++;
      assert.equal(vendorGuest, true);
      return { proof: { objectKey, fileName: 'stored.png', sizeBytes: fileBuffer.length, contentType: 'image/png' } };
    }
  });
  const scope = { tenant, user: { _id: 'user-1' }, bookingId: current._id };
  const input = {
    ...scope, body: { paymentReference: '  verified-by-bank-123  ', objectKey: 'client-supplied' },
    fileBuffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  };
  await assert.rejects(bookingService.updateVendorBookingStatus({ ...scope, status: 'confirmed' }), { statusCode: 409 });
  await assert.rejects(bookingService.rescheduleVendorBooking({ ...scope, scheduledStartAt: '2026-07-06T01:00:00.000Z' }), { statusCode: 409 });
  current.customerUserId = 'customer-1';
  await assert.rejects(bookingService.attachVendorGuestPaymentProof(input), { statusCode: 409 });
  current.customerUserId = null;
  current.pendingExpiresAt = '2026-07-04T00:15:00.000Z';
  await assert.rejects(bookingService.attachVendorGuestPaymentProof(input), { statusCode: 409 });
  current.pendingExpiresAt = '2026-07-05T00:15:00.000Z';
  const attached = await bookingService.attachVendorGuestPaymentProof(input);
  assert.equal(attached.paymentProofObjectKey, objectKey);
  assert.equal(attached.paymentReference, 'verified-by-bank-123');
  assert.equal(attached.paymentStatus, 'pending');
  assert.equal(attached.status, 'pending');
  await assert.rejects(bookingService.attachVendorGuestPaymentProof(input), { statusCode: 409 });
  assert.equal(uploads, 1);
  const verified = await bookingService.verifyVendorBookingPayment(scope);
  assert.equal(verified.paymentStatus, 'paid');
  assert.equal(verified.status, 'pending');
  const confirmed = await bookingService.updateVendorBookingStatus({ ...scope, status: 'confirmed' });
  assert.equal(confirmed.status, 'confirmed');
});

test('vendor guest creation denies staff without booking management permission', async () => {
  let created = false;
  const bookingService = buildBookingService({
    scopedTransaction: async (options, callback) => {
      const client = { query: async () => ({ rows: [{ role: 'staff', roles: [] }] }) };
      if (!await options.authorize(client, options)) throw Object.assign(new Error('Not authorized'), { statusCode: 403 });
      return callback(client, {});
    },
    createBooking: async () => { created = true; }
  });
  await assert.rejects(bookingService.createVendorGuestBooking({
    tenant, location, user: { _id: 'user-1' }, operationKey: 'phone-forbidden',
    body: { serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest' }
  }), { statusCode: 403 });
  assert.equal(created, false);
});

test('vendor guest creation rejects malformed emails and opt-in without a destination', async () => {
  const bookingService = buildBookingService({});
  const input = {
    tenant, location, user: { _id: 'user-1' }, operationKey: 'phone-email',
    body: { serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest' }
  };
  await assert.rejects(bookingService.createVendorGuestBooking({ ...input, body: { ...input.body, customerEmail: 'invalid' } }),
    { statusCode: 400, message: 'Enter a valid customer email address.' });
  await assert.rejects(bookingService.createVendorGuestBooking({ ...input, body: { ...input.body, notifyByEmail: true } }),
    { statusCode: 400, message: 'Enter a customer email address to send booking updates.' });
});

test('manual booking links only a revalidated tenant contact and keeps guest email separate from opt-in', async (t) => {
  const v4 = require('../src/services/bookingSelectionServiceV4');
  const reservation = require('../src/services/bookingResourceReservationService');
  const admission = require('../src/services/resourceBookingPriceAdmission');
  t.mock.method(v4, 'enabled', () => false);
  t.mock.method(v4, 'readReceipt', async () => null);
  t.mock.method(v4, 'writeReceipt', async () => {});
  t.mock.method(admission, 'assertLegacyAllowed', async () => {});
  t.mock.method(reservation, 'reserveCreatedBooking', async () => {});
  t.mock.method(reservation, 'assertBookingReservationCurrent', async () => {});
  const emailQueue = [];
  let createdData;
  const bookingService = buildBookingService({
    availability: { blocks: [{ _id: 'all', serviceId: null, weekday: 1, startsAt: '09:00', endsAt: '12:00', capacity: 2, isActive: true }], exceptions: [] },
    findVendorBookingCustomer: async (tenantId, { source, id }) =>
      tenantId === tenant._id && source === 'ticket' && id === '42'
        ? { name: 'Tenant customer', email: 'owner@example.com', userId: '123' } : null,
    createBooking: async data => {
      createdData = data;
      return { ...data, _id: 'booking-1', status: 'pending', paymentStatus: 'unpaid' };
    },
    updateBooking: async (_id, data) => ({ ...createdData, ...data, _id: 'booking-1', paymentStatus: 'unpaid' }),
    enqueueVendorBookingEmail: async booking => { emailQueue.push(booking); }
  });
  const body = { serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest', customerEmail: ' Guest@Example.COM ' };
  body.reviewedQuote = await bookingService.quoteVendorGuestBooking({ tenant, location, body });
  const input = { tenant, location, user: { _id: 'user-1' }, operationKey: 'phone-customer-pick', body };
  const guest = await bookingService.createVendorGuestBooking(input);
  assert.equal(guest.customerEmail, 'guest@example.com');
  assert.equal(guest.customerUserId, null);
  assert.equal(guest.notifyByEmail, false);
  await assert.rejects(bookingService.createVendorGuestBooking({ ...input, body: { ...body, customerRecord: { source: 'booking', id: '43' } } }), { statusCode: 404 });
  const linked = await bookingService.createVendorGuestBooking({
    ...input, body: { ...body, notifyByEmail: true, customerRecord: { source: 'ticket', id: '42' } }
  });
  assert.equal(linked.customerUserId, '123');
  assert.equal(linked.customerName, 'Tenant customer');
  assert.equal(linked.customerEmail, 'owner@example.com');
  assert.equal(linked.notifyByEmail, true);
  assert.deepEqual(emailQueue, [guest, linked]);
});

test('vendor guest creation rejects a changed V4 quote before creating a booking', async (t) => {
  const v4 = require('../src/services/bookingSelectionServiceV4');
  t.mock.method(v4, 'assertEnabled', () => {});
  t.mock.method(v4, 'assertReady', async () => {});
  t.mock.method(v4, 'readReceipt', async () => null);
  t.mock.method(v4, 'capturePlan', async () => ({ paymentRequired: false }));
  t.mock.method(v4, 'quote', async () => ({ totalCents: 200 }));
  let created = false;
  const bookingService = buildBookingService({ createBooking: async () => { created = true; } });
  await assert.rejects(bookingService.createVendorGuestBooking({
    tenant, location, user: { _id: 'user-1' }, operationKey: 'phone-quote',
    body: { selectionContractVersion: 4, serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest', reviewedQuote: { totalCents: 100 } }
  }), { statusCode: 409, code: 'BOOKING_PRICE_CHANGED' });
  assert.equal(created, false);
});

test('vendor V4 guest creation persists, reserves and confirms in one scoped transaction', async (t) => {
  const v4 = require('../src/services/bookingSelectionServiceV4');
  const reservation = require('../src/services/bookingResourceReservationService');
  const events = [];
  const quote = { totalCents: 100, lines: [{ serviceId: 'service-1', amountCents: 100 }] };
  t.mock.method(v4, 'assertEnabled', () => {});
  t.mock.method(v4, 'assertReady', async () => {});
  t.mock.method(v4, 'readReceipt', async () => null);
  t.mock.method(v4, 'writeReceipt', async () => { events.push('receipt'); });
  t.mock.method(v4, 'capturePlan', async () => ({ paymentRequired: false, executionMode: 'parallel', captured: {
    serviceSelections: [{ serviceId: 'service-1', serviceSelectionId: 'root' }],
    items: [{ serviceSelectionId: 'root', selectionKind: 'resource', durationMinutes: 60 }]
  } }));
  t.mock.method(v4, 'quote', async () => quote);
  t.mock.method(v4, 'persist', async () => { events.push('persist'); });
  t.mock.method(v4, 'confirm', async () => { events.push('reserve'); });
  t.mock.method(reservation, 'assertBookingReservationCurrent', async ({ booking }) => { assert.equal(booking.status, 'confirmed'); events.push('verify'); });
  let createdData;
  const bookingService = buildBookingService({
    createBooking: async (data) => { createdData = data; events.push('create'); return { ...data, _id: 'booking-1', status: 'pending', paymentStatus: 'unpaid' }; },
    updateBooking: async (_id, data) => { events.push('confirm'); return { ...createdData, _id: 'booking-1', selectionContractVersion: 4, status: data.status, paymentStatus: 'unpaid' }; },
    consumeAllowance: async () => { events.push('allowance'); }
  });
  const result = await bookingService.createVendorGuestBooking({ tenant, location, user: { _id: 'user-1' }, operationKey: 'phone-v4', body: {
    selectionContractVersion: 4, serviceSlug: 'consultation', scheduledStartAt: '2026-07-06T01:00:00.000Z', customerName: 'Guest', reviewedQuote: quote
  } });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(events, ['create', 'allowance', 'persist', 'reserve', 'confirm', 'verify', 'receipt']);
});

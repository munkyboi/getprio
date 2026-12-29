const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");

function buildAsyncHandlerMock() {
  return (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function buildErrorHandlerMock() {
  return (error, _req, res, _next) => {
    res.status(error.statusCode || 500).json({
      message: error.message || "Unexpected server error."
    });
  };
}

function buildPublicAuthMock() {
  const readUser = (req) => req.headers["x-test-auth-mode"] === "customer"
    ? {
        _id: "user-1",
        roles: ["customer"],
        email: "customer@example.com",
        phone: "09171234567"
      }
    : null;

  return {
    maybeAuthenticate(req, _res, next) {
      req.user = readUser(req);
      next();
    },
    async revalidateAuthenticatedUser(req) {
      req.user = readUser(req);
      if (!req.user) {
        throw Object.assign(new Error("Authentication required."), { statusCode: 401 });
      }
    }
  };
}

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
      // Try next candidate.
    }
  }

  throw new Error(`Unable to resolve mock path: ${requestPath}`);
}

function requireWithMocks(targetPath, mocks) {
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

async function startServer(router, basePath) {
  const app = express();
  app.use(express.json());
  app.use(basePath, router);
  app.use(buildErrorHandlerMock());

  const server = await new Promise((resolve) => {
    const nextServer = app.listen(0, () => resolve(nextServer));
  });

  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}${basePath}`
  };
}

async function stopServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function buildPublicRouter(ticket, cancelTicketMock, publicCapabilities = {
  queue: true,
  booking: true,
  campaigns: true,
  branding: true
}, publicFlowMocks = {}, locationTimezones = {}) {
  const vendorProfiles = [
    {
      name: "Demo Tenant",
      slug: "demo",
      category: "Clinic",
      description: "Public queue and booking profile.",
      imageUrl: "",
      locations: [
        {
          name: "Ayala",
          slug: "ayala",
          city: "Cebu City",
          province: "Cebu",
          country: "Philippines",
          contactEmail: "hello@demo.test",
          contactPhone: "+639171234567",
          isPrimary: true,
          hours: [
            { weekday: 0, opensAt: "08:00", closesAt: "17:00", isClosed: false },
            { weekday: 1, opensAt: "", closesAt: "", isClosed: true }
          ]
        },
        {
          name: "West",
          slug: "west",
          city: "Mandaue",
          province: "Cebu",
          country: "Philippines",
          contactEmail: "west@demo.test",
          contactPhone: "+639179876543",
          isPrimary: false,
          hours: [
            { weekday: 0, opensAt: "10:00", closesAt: "19:00", isClosed: false }
          ]
        }
      ],
      location: {
        name: "Ayala",
        slug: "ayala",
        city: "Cebu City",
        province: "Cebu",
        country: "Philippines"
      }
    }
  ];

  return requireWithMocks("../src/routes/publicRoutes.js", {
    "../services/queueJourneyPublicProjection": { attach: async (snapshot) => snapshot },
    "../middleware/auth": buildPublicAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tenants": {
      listPublicVendorProfiles: publicFlowMocks.listPublicVendorProfiles || (async ({ search, categories = [] } = {}) => {
        const discoveryProfiles = categories.length ? vendorProfiles.filter((vendor) => categories.includes(vendor.category.toLowerCase())) : vendorProfiles;
        return search && !JSON.stringify(discoveryProfiles).toLowerCase().includes(String(search).toLowerCase())
          ? []
          : discoveryProfiles;
      }),
      findPublicVendorProfileBySlug: async (slug) =>
        slug === "demo" ? vendorProfiles[0] : null,
      findTenantBySlug: async () => ({
        _id: "tenant-1",
        slug: "demo",
        name: "Demo Tenant",
        isActive: true,
        publicProfileEnabled: true,
        vendorApprovalStatus: "approved"
      }),
      findTenantById: async () => ({ _id: "tenant-1", slug: "demo", name: "Demo Tenant" })
    },
    "../repositories/storeLocations": {
      findPrimaryLocationByTenantId: async () => ({
        _id: "location-1",
        tenantId: "tenant-1",
        slug: "ayala",
        name: "Ayala",
        timezone: Object.hasOwn(locationTimezones, "ayala") ? locationTimezones.ayala : "Asia/Manila",
        isPrimary: true,
        isActive: true
      }),
      findLocationByTenantAndSlug: async (_tenantId, slug) =>
        slug === "west"
          ? {
              _id: "location-2",
              tenantId: "tenant-1",
              slug: "west",
              name: "West",
              contactEmail: "west@demo.test",
              contactPhone: "+639179876543",
              timezone: Object.hasOwn(locationTimezones, "west") ? locationTimezones.west : "America/Los_Angeles",
              isPrimary: false,
              isActive: true
            }
          : {
              _id: "location-1",
              tenantId: "tenant-1",
              slug: "ayala",
              name: "Ayala",
              contactEmail: "hello@demo.test",
              contactPhone: "+639171234567",
              timezone: Object.hasOwn(locationTimezones, "ayala") ? locationTimezones.ayala : "Asia/Manila",
              isPrimary: true,
              isActive: true
            },
      findLocationById: async (locationId) =>
        locationId === "location-2"
          ? {
              _id: "location-2",
              tenantId: "tenant-1",
              slug: "west",
              name: "West",
              timezone: "Asia/Manila",
              isPrimary: false,
              isActive: true
            }
          : {
              _id: "location-1",
              tenantId: "tenant-1",
              slug: "ayala",
              name: "Ayala",
              timezone: "Asia/Manila",
              isPrimary: true,
              isActive: true
            }
    },
    "../repositories/publicBoardThemes": {
      getResolvedTheme: async (_tenantId, _locationId, options = {}) => ({
        scope: options.mediaOnly ? "tenant" : "location",
        theme: {
          presetId: "classic",
          heroTitle: "Demo board",
          heroSubtitle: "Ayala",
          logoUrl: "https://cdn.example.test/logo.png",
          backgroundImageUrl: "https://cdn.example.test/background.png",
          pageBackgroundColor: "#f8efe3",
          cardBackgroundColor: "#fffaf4",
          cardAlpha: 0.9,
          cardBorderSize: 1,
          cardBorderRadius: 28,
          cardBorderColor: "#eadccf",
          headerColor: "#24160f",
          subheaderColor: "#8a5c39",
          bodyColor: "#3f3027",
          buttonBackgroundColor: "#ea6a1f",
          buttonTextColor: "#ffffff",
          buttonBorderColor: "#ea6a1f"
        }
      })
    },
    "../repositories/vendorServices": {
      listServicesByTenantId: async () => [
        {
          _id: "service-1",
          tenantId: "tenant-1",
          name: "General consultation",
          slug: "general-consultation",
          description: "A bookable public service.",
          durationMinutes: 30,
          allowBookingQuantity: false,
          bookingQuantityLabel: "Units",
          manualPaymentRequired: true,
          priceAmountCents: 50000,
          currency: "PHP",
          priceDisplay: "PHP 500",
          isActive: true,
          sortOrder: 1,
          createdAt: new Date(),
          updatedAt: new Date()
        },
        {
          _id: "service-2",
          tenantId: "tenant-1",
          name: "Hidden service",
          slug: "hidden-service",
          description: "Inactive services are not public.",
          durationMinutes: 45,
          allowBookingQuantity: false,
          bookingQuantityLabel: "Units",
          manualPaymentRequired: false,
          priceAmountCents: 75000,
          currency: "PHP",
          priceDisplay: "PHP 750",
          isActive: false,
          sortOrder: 2,
          createdAt: new Date(),
          updatedAt: new Date()
        }
      ]
    },
    "../repositories/locationServices": {
      listLocationServicesByTenantId: async () => [
        {
          _id: "location-service-1",
          tenantId: "tenant-1",
          locationId: "location-1",
          serviceId: "service-1",
          capacity: 3,
          isActive: true,
          sortOrder: 1,
          priceAmountCents: 50000,
          priceDisplay: "PHP 500",
          imageUrl: "",
          createdAt: new Date(),
          updatedAt: new Date()
        },
        {
          _id: "location-service-2",
          tenantId: "tenant-1",
          locationId: "location-1",
          serviceId: "service-2",
          capacity: 1,
          isActive: true,
          sortOrder: 2,
          priceAmountCents: 75000,
          priceDisplay: "PHP 750",
          imageUrl: "",
          createdAt: new Date(),
          updatedAt: new Date()
        }
      ],
      listLocationServicesByLocationId: async () => [
        {
          _id: "location-service-1",
          tenantId: "tenant-1",
          locationId: "location-1",
          serviceId: "service-1",
          capacity: 3,
          isActive: true,
          sortOrder: 1,
          priceAmountCents: 50000,
          priceDisplay: "PHP 500",
          imageUrl: "",
          createdAt: new Date(),
          updatedAt: new Date()
        },
        {
          _id: "location-service-2",
          tenantId: "tenant-1",
          locationId: "location-1",
          serviceId: "service-2",
          capacity: 1,
          isActive: true,
          sortOrder: 2,
          priceAmountCents: 75000,
          priceDisplay: "PHP 750",
          imageUrl: "",
          createdAt: new Date(),
          updatedAt: new Date()
        }
      ]
    },
    "../repositories/tickets": {
      findTicketByLookupCode: async () => ticket,
      findTicketByTenantAndLookupCode: async () => ticket
    },
    "../services/queueEvents": {
      subscribe: () => () => {}
    },
    "../services/turnstileService": {
      verifyTurnstileToken: publicFlowMocks.verifyTurnstileToken || (async () => ({ success: true }))
    },
    "../services/queueJoinOtpService": {
      requestJoinOtp: publicFlowMocks.requestJoinOtp || (async () => ({ otpId: "otp-1" })),
      resendJoinOtp: async () => ({ otpId: "otp-2" }),
      verifyJoinOtp: async () => ({})
    },
    "../services/queueJoinPaymentService": {
      handleDirectJoin: publicFlowMocks.handleDirectJoin || (async () => ({})),
      handleVerifiedJoin: async () => ({}),
      syncQueueJoinPayment: async () => ({ synced: true, paid: false })
    },
    "../services/queueFeeService": {
      assertTenantCanAcceptCustomerJoins: async () => {},
      getQueueFeeForTenant: async () => ({ enabled: false, amountCents: 0, currency: "PHP", displayAmount: "PHP 0.00", planSlug: "economical" })
    },
    "../services/storeHoursService": {
      assertLocationOpenForCustomerJoin: async () => {},
      getOpenStatus: async () => ({ isOpen: true, timezone: "Asia/Manila", summary: "Open", today: null, nextOpenAt: null })
    },
    "../services/entitlementAdmissionService": {
      admit: async () => ({ allowed: true, enforced: true }),
      canDiscover: publicFlowMocks.canDiscover || (async () => true),
      resolvePublicCapabilities: async () => publicCapabilities
    },
    "../services/notificationService": {
      sendEmail: publicFlowMocks.sendEmail || (async () => {}),
      sendSms: async () => {}
    },
    "../repositories/platform": {
      getPlatformSettings: async () => ({ enterpriseInquiryEmail: "ops@getprio.test" })
    },
    "../services/queueService": {
      getQueueSnapshot: async (_tenant, options = {}) => ({
        tenant: { name: "Demo Tenant", slug: "demo", isActive: true, queueFee: { enabled: false, amountCents: 0, currency: "PHP", displayAmount: "PHP 0.00", planSlug: "economical" } },
        location: { name: "Ayala", slug: "ayala", timezone: "Asia/Manila", openStatus: { isOpen: true }, hours: [] },
        publicBoardTheme: { scope: "location", theme: {} },
        queueDay: { isClosed: false, queueDateKey: "20260606", closedAt: null, reopenedAt: null, closureReason: null },
        stats: { waitingCount: 1, estimatedWaitMinutes: 5, servedToday: 0 },
        current: null,
        nextUp: ticket
          ? [{
              id: ticket._id,
              ticketNumber: ticket.ticketNumber,
              customerName: ticket.customerName,
              status: ticket.status,
              position: 1
            }]
          : [],
        history: [],
        usage: { periodStart: new Date(), periodEnd: null, emailsSentThisPeriod: 0 },
        focusTicket: options.lookupCode && ticket
          ? {
              id: ticket._id,
              lookupCode: ticket.lookupCode,
              ticketNumber: ticket.ticketNumber,
              customerName: ticket.customerName,
              status: ticket.status
            }
          : null
      }),
      cancelTicket: cancelTicketMock
    }
  });
}

test("enterprise inquiries require verification and enforce anti-abuse controls", async () => {
  const deliveries = [];
  const verifications = [];
  const router = buildPublicRouter(
    null,
    async () => ({}),
    undefined,
    {
      verifyTurnstileToken: async (input) => {
        verifications.push(input);
        return { success: input.token === "valid-token" };
      },
      sendEmail: async (payload) => deliveries.push(payload)
    }
  );
  const { server, baseUrl } = await startServer(router, "/api/public");
  const validInquiry = {
    businessName: "Demo Business",
    contactName: "Maria Santos",
    email: "maria@example.com",
    phone: "09171234567",
    message: "We need queue support for three branches.",
    honeypot: "",
    turnstileToken: "valid-token"
  };

  try {
    const validResponse = await fetch(`${baseUrl}/enterprise-inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validInquiry)
    });
    assert.equal(validResponse.status, 201);
    assert.equal(deliveries.length, 1);
    assert.equal(verifications.length, 1);
    assert.equal(verifications[0].token, "valid-token");

    const failedVerificationResponse = await fetch(`${baseUrl}/enterprise-inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validInquiry, turnstileToken: "invalid-token" })
    });
    assert.equal(failedVerificationResponse.status, 400);
    assert.match((await failedVerificationResponse.json()).message, /verification failed/i);
    assert.equal(deliveries.length, 1);

    const oversizedResponse = await fetch(`${baseUrl}/enterprise-inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validInquiry, message: "x".repeat(1001) })
    });
    assert.equal(oversizedResponse.status, 400);
    assert.match((await oversizedResponse.json()).message, /1,000 characters or fewer/i);
    assert.equal(deliveries.length, 1);

    const honeypotResponse = await fetch(`${baseUrl}/enterprise-inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validInquiry, honeypot: "https://spam.example" })
    });
    assert.equal(honeypotResponse.status, 201);
    assert.equal(deliveries.length, 1);
    assert.equal(verifications.length, 3);

    const finalAllowedResponse = await fetch(`${baseUrl}/enterprise-inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validInquiry, honeypot: "spam" })
    });
    assert.equal(finalAllowedResponse.status, 201);

    const rateLimitedResponse = await fetch(`${baseUrl}/enterprise-inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validInquiry)
    });
    assert.equal(rateLimitedResponse.status, 429);
  } finally {
    await stopServer(server);
  }
});

test("public vendor discovery validates category filters and combines choices", async () => {
  const router = buildPublicRouter(null, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");
  try {
    const found = await fetch(`${baseUrl}/vendors?category=OTHER&category=%20CLINIC%20`);
    assert.equal(found.status, 200);
    assert.equal((await found.json()).vendors.length, 1);
    const missing = await fetch(`${baseUrl}/vendors?category=OTHER`);
    assert.equal((await missing.json()).vendors.length, 0);
    const invalid = await fetch(`${baseUrl}/vendors?category=${"x".repeat(101)}`);
    assert.equal(invalid.status, 400);
    const many = await fetch(`${baseUrl}/vendors?${new URLSearchParams(Array.from({ length: 21 }, () => ["category", "Clinic"]))}`);
    assert.equal(many.status, 400);
  } finally { await stopServer(server); }
});

test("public vendor pages advance past filtered candidates without exposing their identifiers", async () => {
  const profiles = ["hidden-a", "hidden-b", "visible-c"].map((slug, index) => ({
    _id: index + 1, slug, name: slug, category: "Clinic", locations: [], location: {}
  }));
  const queries = [];
  const entitlements = [];
  const router = buildPublicRouter(null, async () => ({}), undefined, {
    listPublicVendorProfiles: async (options) => {
      queries.push(options);
      if (options.pageOffset === undefined) return [];
      return profiles.slice(options.pageOffset, options.pageOffset + options.limit + 1);
    },
    canDiscover: async (id) => {
      entitlements.push(id);
      return id === 3;
    }
  });
  const { server, baseUrl } = await startServer(router, "/api/public");
  try {
    const url = `${baseUrl}/vendors?paginate=1&limit=2&search=clinic&category=Clinic`;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { vendors: [], nextCursor: "2" });
    assert.deepEqual(queries[0], { pageOffset: 0, limit: 2, search: "clinic", categories: ["clinic"] });
    assert.deepEqual(entitlements, [1, 2], "the lookahead candidate is evaluated on its own page");

    const second = await fetch(`${url}&cursor=2`);
    assert.equal(second.status, 200);
    const finalPage = await second.json();
    assert.equal(finalPage.nextCursor, null);
    assert.deepEqual(finalPage.vendors.map((vendor) => vendor.slug), ["visible-c"]);
    assert.equal(Object.hasOwn(finalPage.vendors[0], "_id"), false);
    assert.deepEqual(entitlements, [1, 2, 3]);

    for (const cursor of ["", "-1", "1.5", "2147483648", "1&cursor=2"]) {
      assert.equal((await fetch(`${url}&cursor=${cursor}`)).status, 400);
    }
    assert.equal(queries.length, 2, "invalid offsets are rejected before repository access");
    assert.deepEqual(await (await fetch(`${baseUrl}/vendors?limit=2`)).json(), { vendors: [] });
    assert.equal(Object.hasOwn(queries[2], "pageOffset"), false);
  } finally { await stopServer(server); }
});

test("public vendor discovery returns approved public profile cards", async () => {
  const router = buildPublicRouter(null, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/vendors?search=clinic`);

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.vendors.length, 1);
    assert.deepEqual(Object.keys(body.vendors[0]).sort(), [
      "businessProfileTheme",
      "capabilities",
      "category",
      "description",
      "imageUrl",
      "location",
      "locationServices",
      "locations",
      "name",
      "publicBoardTheme",
      "services",
      "slug"
    ]);
    assert.equal(body.vendors[0].slug, "demo");
    assert.equal(body.vendors[0].location.city, "Cebu City");
    assert.equal(body.vendors[0].locations.length, 2);
    assert.equal(body.vendors[0].locations[1].slug, "west");
    assert.equal(body.vendors[0].locations[0].hours[0].opensAt, "08:00");
    assert.equal(typeof body.vendors[0].locations[0].openStatus.isOpen, "boolean");
    assert.equal(typeof body.vendors[0].locations[0].openStatus.summary, "string");
    assert.equal(body.vendors[0].services.length, 1);
    assert.equal(body.vendors[0].services[0].slug, "general-consultation");
    assert.equal(body.vendors[0].services[0].manualPaymentRequired, true);
    assert.equal(body.vendors[0].services[0].tenantId, undefined);
    assert.equal(body.vendors[0].publicBoardTheme.theme.logoUrl, "https://cdn.example.test/logo.png");
    assert.equal(body.vendors[0].businessProfileTheme.theme.logoUrl, "https://cdn.example.test/logo.png");
    assert.equal(body.vendors[0].contactEmail, undefined);
  } finally {
    await stopServer(server);
  }
});

test("public vendor discovery can match non-primary branch locations", async () => {
  const router = buildPublicRouter(null, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/vendors?search=mandaue`);

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.vendors.length, 1);
    assert.equal(body.vendors[0].locations[1].name, "West");
  } finally {
    await stopServer(server);
  }
});

test("public vendor profile returns 404 for unavailable vendors", async () => {
  const router = buildPublicRouter(null, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/vendors/private-vendor`);

    assert.equal(response.status, 404);
    const body = await response.json();
    assert.match(body.message, /vendor not found/i);
  } finally {
    await stopServer(server);
  }
});

test("public queue snapshot returns 404 for an unknown ticket lookup code", async () => {
  const router = buildPublicRouter(null, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/location/ayala/queue?lookupCode=NOT-A-REAL-TICKET`);

    assert.equal(response.status, 404);
    const body = await response.json();
    assert.match(body.message, /queue ticket not found/i);
  } finally {
    await stopServer(server);
  }
});

test("customer cannot load another account owner's queue ticket details", async () => {
  const router = buildPublicRouter(
    {
      _id: "ticket-2",
      tenantId: "tenant-1",
      locationId: "location-1",
      userId: "other-user",
      lookupCode: "OTHER123",
      ticketNumber: "DMO-002",
      customerName: "Other Customer",
      status: "waiting"
    },
    async () => ({})
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(
      `${baseUrl}/tenant/demo/location/ayala/queue?lookupCode=OTHER123`,
      { headers: { "x-test-auth-mode": "customer" } }
    );

    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /Other Customer/);
  } finally {
    await stopServer(server);
  }
});

test("linked queue ticket details require their authenticated account owner", async () => {
  const linkedTicket = {
    _id: "ticket-1",
    tenantId: "tenant-1",
    locationId: "location-1",
    userId: "user-1",
    lookupCode: "OWNER123",
    ticketNumber: "DMO-001",
    customerName: "Customer One",
    status: "waiting"
  };
  const router = buildPublicRouter(linkedTicket, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const anonymousResponse = await fetch(
      `${baseUrl}/tenant/demo/location/ayala/queue?lookupCode=OWNER123`
    );
    assert.equal(anonymousResponse.status, 401);

    const ownerResponse = await fetch(
      `${baseUrl}/tenant/demo/location/ayala/queue?lookupCode=OWNER123`,
      { headers: { "x-test-auth-mode": "customer" } }
    );
    assert.equal(ownerResponse.status, 200, await ownerResponse.clone().text());
    assert.equal((await ownerResponse.json()).focusTicket.ticketNumber, "DMO-001");
  } finally {
    await stopServer(server);
  }
});

test("legacy and streaming ticket detail endpoints reject another account owner", async () => {
  const linkedTicket = {
    _id: "ticket-2",
    tenantId: "tenant-1",
    locationId: "location-1",
    userId: "other-user",
    lookupCode: "OTHER123",
    ticketNumber: "DMO-002",
    customerName: "Other Customer",
    status: "waiting"
  };
  const router = buildPublicRouter(linkedTicket, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const legacyResponse = await fetch(
      `${baseUrl}/ticket/OTHER123`,
      { headers: { "x-test-auth-mode": "customer" } }
    );
    assert.equal(legacyResponse.status, 403);
    assert.doesNotMatch(await legacyResponse.text(), /Other Customer/);

    const streamResponse = await fetch(
      `${baseUrl}/tenant/demo/location/ayala/stream?lookupCode=OTHER123`,
      { headers: { "x-test-auth-mode": "customer" } }
    );
    assert.equal(streamResponse.status, 403);
    assert.doesNotMatch(await streamResponse.text(), /Other Customer/);
  } finally {
    await stopServer(server);
  }
});

test("public queue board snapshots do not expose raw customer identities", async () => {
  const router = buildPublicRouter(
    {
      _id: "ticket-2",
      tenantId: "tenant-1",
      locationId: "location-1",
      userId: "other-user",
      lookupCode: "OTHER123",
      ticketNumber: "DMO-002",
      customerName: "Other Customer",
      status: "waiting"
    },
    async () => ({})
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/location/ayala/queue`);
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.doesNotMatch(body, /Other Customer/);
  } finally {
    await stopServer(server);
  }
});

test("public vendor profile includes the resolved public board theme", async () => {
  const router = buildPublicRouter(null, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/vendors/demo`);

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.vendor.publicBoardTheme.scope, "location");
    assert.equal(body.vendor.publicBoardTheme.theme.logoUrl, "https://cdn.example.test/logo.png");
    assert.equal(body.vendor.publicBoardTheme.theme.backgroundImageUrl, "https://cdn.example.test/background.png");
    assert.equal(body.vendor.services[0].slug, "general-consultation");
    assert.equal(body.vendor.services[0].manualPaymentRequired, true);
    assert.equal(body.vendor.locations[0].hours[0].closesAt, "17:00");
    assert.equal(body.vendor.contactEmail, undefined);
    assert.equal(body.vendor.contactPhone, undefined);
    assert.equal(body.vendor.locations[0].contactEmail, "hello@demo.test");
    assert.equal(body.vendor.locations[0].contactPhone, "+639171234567");
    assert.equal(body.vendor.locations[0].timezone, "Asia/Manila");
    assert.equal(body.vendor.locations[1].timezone, "America/Los_Angeles");
  } finally {
    await stopServer(server);
  }
});

test("public vendor profile omits missing or invalid legacy location timezones", async () => {
  const router = buildPublicRouter(null, async () => ({}), undefined, {}, {
    ayala: undefined,
    west: "Invalid/Zone"
  });
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/vendors/demo`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.vendor.locations[0].timezone, undefined);
    assert.equal(body.vendor.locations[1].timezone, undefined);
  } finally {
    await stopServer(server);
  }
});

test("public vendor profile suppresses surfaces excluded by the effective plan", async () => {
  const router = buildPublicRouter(null, async () => ({}), {
    queue: true,
    booking: false,
    campaigns: false,
    branding: false
  });
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/vendors/demo`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body.vendor.capabilities, {
      queue: true,
      booking: false,
      campaigns: false,
      branding: false
    });
    assert.deepEqual(body.vendor.services, []);
    assert.deepEqual(body.vendor.locationServices, []);
    assert.equal(body.vendor.publicBoardTheme, null);
    assert.equal(body.vendor.businessProfileTheme.scope, "tenant");
    assert.equal(body.vendor.businessProfileTheme.theme.logoUrl, "https://cdn.example.test/logo.png");
  } finally {
    await stopServer(server);
  }
});

test("public vendor services endpoint hides disabled services", async () => {
  const router = buildPublicRouter(null, async () => ({}));
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/vendors/demo/locations/ayala/services`);

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.services.length, 1);
    assert.equal(body.services[0].slug, "general-consultation");
    assert.equal(body.services[0].capacity, 3);
    assert.equal(body.services[0].locationServiceId, "location-service-1");
  } finally {
    await stopServer(server);
  }
});

test("public cancellation rejects requests without matching ownership proof", async () => {
  const router = buildPublicRouter(
    {
      _id: "ticket-1",
      tenantId: "tenant-1",
      userId: null,
      lookupCode: "ABC12345",
      customerEmail: "owner@example.com",
      customerPhone: "09998887777",
      status: "waiting"
    },
    async () => ({})
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/tickets/ABC12345`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });

    assert.equal(response.status, 403);
    const body = await response.json();
    assert.match(body.message, /could not verify/i);
  } finally {
    await stopServer(server);
  }
});

test("public cancellation allows guest owner with matching email", async () => {
  let cancelledLookupCode = null;
  const router = buildPublicRouter(
    {
      _id: "ticket-1",
      tenantId: "tenant-1",
      userId: null,
      lookupCode: "ABC12345",
      customerEmail: "owner@example.com",
      customerPhone: "09998887777",
      status: "waiting"
    },
    async (_tenant, lookupCode, options) => {
      cancelledLookupCode = lookupCode;
      assert.equal(options.actorUserId, undefined);
      assert.equal(options.vendorTicketId, undefined);
      assert.deepEqual(options.customerContact, { customerEmail: "owner@example.com", customerPhone: undefined });
      return {
        ticket: { lookupCode, status: "cancelled" },
        snapshot: { queueDay: { isClosed: false } }
      };
    }
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/tickets/ABC12345`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerEmail: "owner@example.com", actorUserId: "user-1", vendorTicketId: "ticket-1" })
    });

    assert.equal(response.status, 200);
    assert.equal(cancelledLookupCode, "ABC12345");
    const body = await response.json();
    assert.equal(body.ticket.status, "cancelled");
  } finally {
    await stopServer(server);
  }
});

test("public cancellation allows authenticated customer owner without contact payload", async () => {
  let cancelled = false;
  const router = buildPublicRouter(
    {
      _id: "ticket-1",
      tenantId: "tenant-1",
      userId: "user-1",
      lookupCode: "ABC12345",
      customerEmail: "customer@example.com",
      customerPhone: "09171234567",
      status: "waiting"
    },
    async (_tenant, _lookupCode, options) => {
      cancelled = true;
      assert.equal(options.actorUserId, "user-1");
      assert.equal(options.vendorTicketId, undefined);
      return {
        ticket: { lookupCode: "ABC12345", status: "cancelled" },
        snapshot: { queueDay: { isClosed: false } }
      };
    }
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/tickets/ABC12345`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "x-test-auth-mode": "customer"
      },
      body: JSON.stringify({ actorUserId: "other-user", vendorTicketId: "ticket-1" })
    });

    assert.equal(response.status, 200);
    assert.equal(cancelled, true);
  } finally {
    await stopServer(server);
  }
});

test("public cancellation allows a pending carry-over ticket", async () => {
  let cancelled = false;
  const router = buildPublicRouter(
    {
      _id: "ticket-carry-over",
      tenantId: "tenant-1",
      userId: null,
      lookupCode: "CARRY010",
      customerEmail: "owner@example.com",
      customerPhone: "09998887777",
      status: "pending_carry_over"
    },
    async () => {
      cancelled = true;
      return {
        ticket: { lookupCode: "CARRY010", status: "cancelled" },
        snapshot: { queueDay: { isClosed: true } }
      };
    }
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/tickets/CARRY010`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerEmail: "owner@example.com" })
    });

    assert.equal(response.status, 200);
    assert.equal(cancelled, true);
    const body = await response.json();
    assert.equal(body.ticket.status, "cancelled");
  } finally {
    await stopServer(server);
  }
});

test("public cancellation returns 409 for non-waiting tickets", async () => {
  const router = buildPublicRouter(
    {
      _id: "ticket-1",
      tenantId: "tenant-1",
      userId: null,
      lookupCode: "ABC12345",
      customerEmail: "owner@example.com",
      customerPhone: "09998887777",
      status: "served"
    },
    async () => {
      throw new Error("cancelTicket should not run");
    }
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/tickets/ABC12345`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerEmail: "owner@example.com" })
    });

    assert.equal(response.status, 409);
    const body = await response.json();
    assert.match(body.message, /only waiting or carried-over tickets can be cancelled/i);
  } finally {
    await stopServer(server);
  }
});

test("public cancellation rejects a mismatched location URL for the ticket", async () => {
  let cancelCalled = false;
  const router = buildPublicRouter(
    {
      _id: "ticket-1",
      tenantId: "tenant-1",
      locationId: "location-2",
      userId: null,
      lookupCode: "ABC12345",
      customerEmail: "owner@example.com",
      customerPhone: "09998887777",
      status: "waiting"
    },
    async () => {
      cancelCalled = true;
      throw new Error("cancelTicket should not run");
    }
  );
  const { server, baseUrl } = await startServer(router, "/api/public");

  try {
    const response = await fetch(`${baseUrl}/tenant/demo/location/ayala/tickets/ABC12345`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerEmail: "owner@example.com" })
    });

    assert.equal(response.status, 404);
    assert.equal(cancelCalled, false);
    const body = await response.json();
    assert.match(body.message, /waiting ticket not found/i);
  } finally {
    await stopServer(server);
  }
});

test("public queue snapshots redact tenant and location contact details", async () => {
  require("tsx/cjs");
  const queueService = require("../src/services/queueService.js");
  const billingRepository = require("../src/repositories/billing");
  const notificationDeliveryRepository = require("../src/repositories/notificationDeliveries");
  const publicBoardThemeRepository = require("../src/repositories/publicBoardThemes");
  const queueDayClosureRepository = require("../src/repositories/queueDayClosures");
  const queueDayPauseRepository = require("../src/repositories/queueDayPauses");
  const storeLocationRepository = require("../src/repositories/storeLocations");
  const ticketRepository = require("../src/repositories/tickets");
  const serviceCounters = require("../src/repositories/serviceCounters");
  const queueFeeService = require("../src/services/queueFeeService");
  const storeHoursService = require("../src/services/storeHoursService");

  const originals = [
    [billingRepository, "getActiveSubscriptionByTenantId"],
    [notificationDeliveryRepository, "countSentTransactionalEmails"],
    [publicBoardThemeRepository, "getResolvedTheme"],
    [queueDayClosureRepository, "findActiveClosure"],
    [queueDayPauseRepository, "findActivePause"],
    [storeLocationRepository, "listHoursByLocationId"],
    [storeLocationRepository, "findPrimaryLocationByTenantId"],
    [ticketRepository, "findCurrentCalledTicket"],
    [ticketRepository, "listCalledTickets"],
    [ticketRepository, "countReadyWaitingTickets"],
    [serviceCounters, "listCountersByLocationId"],
    [ticketRepository, "listWaitingTickets"],
    [ticketRepository, "listPendingCarryOverTickets"],
    [ticketRepository, "listSkippedTickets"],
    [ticketRepository, "listHistoryTickets"],
    [ticketRepository, "countServedToday"],
    [ticketRepository, "findTicketByTenantAndLookupCode"],
    [queueFeeService, "getQueueFeeForTenant"],
    [queueFeeService, "getActiveTenantSubscription"],
    [storeHoursService, "getOpenStatus"]
  ].map(([moduleExports, key]) => [moduleExports, key, moduleExports[key]]);

  try {
    billingRepository.getActiveSubscriptionByTenantId = async () => null;
    notificationDeliveryRepository.countSentTransactionalEmails = async () => 0;
    publicBoardThemeRepository.getResolvedTheme = async () => ({ scope: "tenant", theme: {} });
    queueDayClosureRepository.findActiveClosure = async () => null;
    queueDayPauseRepository.findActivePause = async () => null;
    storeLocationRepository.listHoursByLocationId = async () => [];
    storeLocationRepository.findPrimaryLocationByTenantId = async () => null;
    ticketRepository.findCurrentCalledTicket = async () => null;
    ticketRepository.listCalledTickets = async () => [];
    ticketRepository.countReadyWaitingTickets = async () => 0;
    serviceCounters.listCountersByLocationId = async () => [];
    ticketRepository.listWaitingTickets = async () => [];
    ticketRepository.listPendingCarryOverTickets = async () => [];
    ticketRepository.listSkippedTickets = async () => [];
    ticketRepository.listHistoryTickets = async () => [];
    ticketRepository.countServedToday = async () => 0;
    ticketRepository.findTicketByTenantAndLookupCode = async () => null;
    queueFeeService.getQueueFeeForTenant = async () => ({
      enabled: false,
      amountCents: 0,
      currency: "PHP",
      displayAmount: "PHP 0.00",
      planSlug: "economical"
    });
    queueFeeService.getActiveTenantSubscription = async () => null;
    storeHoursService.getOpenStatus = async () => ({
      isOpen: true,
      timezone: "Asia/Manila",
      summary: "Open",
      today: null,
      nextOpenAt: null
    });

    const snapshot = await queueService.getQueueSnapshot(
      {
        _id: "tenant-1",
        name: "Demo Tenant",
        slug: "demo",
        queuePrefix: "DMO",
        averageServiceMinutes: 5,
        notificationThreshold: 3,
        autoPauseEnabled: false,
        autoPauseThreshold: null,
        autoResumeEnabled: false,
        autoResumeVacancyPercent: null,
        contactEmail: "ops@demo.test",
        contactPhone: "09170000000"
      },
      {
        location: {
          _id: "location-2",
          tenantId: "tenant-1",
          name: "West",
          slug: "west",
          addressLine1: "123 Main",
          addressLine2: "",
          city: "Manila",
          province: "Metro Manila",
          postalCode: "1000",
          country: "PH",
          contactEmail: "west@demo.test",
          contactPhone: "09171112222",
          timezone: "Asia/Manila",
          isPrimary: false,
          isActive: true
        }
      }
    );

    assert.equal(snapshot.tenant.contactEmail, undefined);
    assert.equal(snapshot.tenant.contactPhone, undefined);
    assert.equal(snapshot.location.contactEmail, undefined);
    assert.equal(snapshot.location.contactPhone, undefined);
  } finally {
    for (const [moduleExports, key, originalValue] of originals) {
      moduleExports[key] = originalValue;
    }
  }
});

test("public queue snapshots use the ticket location for lookup-code requests", async () => {
  require("tsx/cjs");
  const queueService = require("../src/services/queueService.js");
  const billingRepository = require("../src/repositories/billing");
  const notificationDeliveryRepository = require("../src/repositories/notificationDeliveries");
  const publicBoardThemeRepository = require("../src/repositories/publicBoardThemes");
  const queueDayClosureRepository = require("../src/repositories/queueDayClosures");
  const queueDayPauseRepository = require("../src/repositories/queueDayPauses");
  const storeLocationRepository = require("../src/repositories/storeLocations");
  const ticketRepository = require("../src/repositories/tickets");
  const serviceCounters = require("../src/repositories/serviceCounters");
  const queueFeeService = require("../src/services/queueFeeService");
  const storeHoursService = require("../src/services/storeHoursService");

  const originals = [
    [billingRepository, "getActiveSubscriptionByTenantId"],
    [notificationDeliveryRepository, "countSentTransactionalEmails"],
    [publicBoardThemeRepository, "getResolvedTheme"],
    [queueDayClosureRepository, "findActiveClosure"],
    [queueDayPauseRepository, "findActivePause"],
    [storeLocationRepository, "listHoursByLocationId"],
    [storeLocationRepository, "findPrimaryLocationByTenantId"],
    [storeLocationRepository, "findLocationById"],
    [ticketRepository, "findCurrentCalledTicket"],
    [ticketRepository, "listCalledTickets"],
    [ticketRepository, "countReadyWaitingTickets"],
    [serviceCounters, "listCountersByLocationId"],
    [ticketRepository, "listWaitingTickets"],
    [ticketRepository, "listPendingCarryOverTickets"],
    [ticketRepository, "listSkippedTickets"],
    [ticketRepository, "listHistoryTickets"],
    [ticketRepository, "countServedToday"],
    [ticketRepository, "findTicketByTenantAndLookupCode"],
    [queueFeeService, "getQueueFeeForTenant"],
    [queueFeeService, "getActiveTenantSubscription"],
    [storeHoursService, "getOpenStatus"]
  ].map(([moduleExports, key]) => [moduleExports, key, moduleExports[key]]);

  try {
    billingRepository.getActiveSubscriptionByTenantId = async () => null;
    notificationDeliveryRepository.countSentTransactionalEmails = async () => 0;
    publicBoardThemeRepository.getResolvedTheme = async () => ({ scope: "tenant", theme: {} });
    queueDayClosureRepository.findActiveClosure = async () => null;
    queueDayPauseRepository.findActivePause = async () => null;
    storeLocationRepository.listHoursByLocationId = async () => [];
    storeLocationRepository.findPrimaryLocationByTenantId = async () => ({
      _id: "location-1",
      tenantId: "tenant-1",
      name: "Ayala",
      slug: "ayala",
      timezone: "Asia/Manila",
      isPrimary: true,
      isActive: true
    });
    storeLocationRepository.findLocationById = async (locationId) =>
      locationId === "location-2"
        ? {
            _id: "location-2",
            tenantId: "tenant-1",
            name: "West",
            slug: "west",
            timezone: "Asia/Manila",
            isPrimary: false,
            isActive: true
          }
        : null;
    ticketRepository.findCurrentCalledTicket = async () => null;
    ticketRepository.listCalledTickets = async () => [];
    ticketRepository.countReadyWaitingTickets = async () => 0;
    serviceCounters.listCountersByLocationId = async () => [];
    ticketRepository.listWaitingTickets = async (_tenantId, options = {}) =>
      options.locationId === "location-2"
        ? [
            {
              _id: "ticket-1",
              ticketNumber: "DMO-001",
              customerName: "Ticket Holder",
              status: "waiting",
              joinChannel: "online",
              carriedOverAt: null,
              carryOverCount: 0,
              createdAt: new Date("2026-06-19T01:00:00.000Z")
            }
          ]
        : [];
    ticketRepository.listPendingCarryOverTickets = async () => [];
    ticketRepository.listSkippedTickets = async () => [];
    ticketRepository.listHistoryTickets = async () => [];
    ticketRepository.countServedToday = async () => 0;
    ticketRepository.findTicketByTenantAndLookupCode = async () => ({
      _id: "ticket-1",
      tenantId: "tenant-1",
      locationId: "location-2",
      ticketNumber: "DMO-001",
      customerName: "Ticket Holder",
      status: "waiting",
      dateKey: "20260619",
      lookupCode: "ABC12345",
      createdAt: new Date("2026-06-19T01:00:00.000Z")
    });
    queueFeeService.getQueueFeeForTenant = async () => ({
      enabled: false,
      amountCents: 0,
      currency: "PHP",
      displayAmount: "PHP 0.00",
      planSlug: "economical"
    });
    queueFeeService.getActiveTenantSubscription = async () => null;
    storeHoursService.getOpenStatus = async () => ({
      isOpen: true,
      timezone: "Asia/Manila",
      summary: "Open",
      today: null,
      nextOpenAt: null
    });

    const snapshot = await queueService.getQueueSnapshot(
      {
        _id: "tenant-1",
        name: "Demo Tenant",
        slug: "demo",
        queuePrefix: "DMO",
        averageServiceMinutes: 5,
        notificationThreshold: 3,
        autoPauseEnabled: false,
        autoPauseThreshold: null,
        autoResumeEnabled: false,
        autoResumeVacancyPercent: null
      },
      {
        location: {
          _id: "location-1",
          tenantId: "tenant-1",
          name: "Ayala",
          slug: "ayala",
          timezone: "Asia/Manila",
          isPrimary: true,
          isActive: true
        },
        lookupCode: "ABC12345"
      }
    );

    assert.equal(snapshot.location.slug, "west");
    assert.equal(snapshot.focusTicket.position, 1);
  } finally {
    for (const [moduleExports, key, originalValue] of originals) {
      moduleExports[key] = originalValue;
    }
  }
});

test("public direct and OTP joins cannot claim the vendor walk-in channel", async () => {
  const { server, baseUrl } = await startServer(buildPublicRouter(null, async () => ({})), "/api/public");
  try {
    for (const route of ["join", "join-otp"]) {
      for (const joinChannel of ["vendor", "online", "qr"]) {
        const response = await fetch(`${baseUrl}/tenant/demo/${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ customerName: "Walk-in test", joinChannel, turnstileToken: "valid-token" })
        });
        assert.equal(response.status, joinChannel === "vendor" ? 400 : 201);
        if (joinChannel === "vendor") assert.match((await response.json()).message, /online or QR/);
      }
    }
  } finally { await stopServer(server); }
});

test("public join routes verify guests on online and QR links and preserve signed-in QR verification", async () => {
  const verifiedTokens = [];
  const admitted = [];
  const router = buildPublicRouter(null, async () => ({}), undefined, {
    verifyTurnstileToken: async ({ token }) => {
      verifiedTokens.push(token);
      return { success: token === "verified-test-token" };
    },
    requestJoinOtp: async ({ payload }) => {
      admitted.push({ route: "join-otp", joinChannel: payload.joinChannel });
      return { otpId: "test-otp" };
    },
    handleDirectJoin: async ({ payload }) => {
      admitted.push({ route: "join", joinChannel: payload.joinChannel });
      return {};
    }
  });
  const { server, baseUrl } = await startServer(router, "/api/public");
  const cases = [
    { joinChannel: "online", token: undefined, signedIn: false, expectVerification: true, expectedStatus: 400 },
    { joinChannel: "online", token: "invalid-test-token", signedIn: false, expectVerification: true, expectedStatus: 400 },
    { joinChannel: "online", token: "verified-test-token", signedIn: false, expectVerification: true, expectedStatus: 201 },
    { joinChannel: "qr", token: undefined, signedIn: false, expectVerification: true, expectedStatus: 400 },
    { joinChannel: "qr", token: "verified-test-token", signedIn: false, expectVerification: true, expectedStatus: 201 },
    { joinChannel: "online", token: undefined, signedIn: true, expectVerification: false, expectedStatus: 201 },
    { joinChannel: "qr", token: undefined, signedIn: true, expectVerification: true, expectedStatus: 400 },
    { joinChannel: "qr", token: "verified-test-token", signedIn: true, expectVerification: true, expectedStatus: 201 }
  ];
  try {
    for (const location of ["", "/location/ayala"]) {
      for (const route of ["join", "join-otp"]) {
        for (const { joinChannel, token, signedIn, expectVerification, expectedStatus } of cases) {
          verifiedTokens.length = 0;
          admitted.length = 0;
          const response = await fetch(`${baseUrl}/tenant/demo${location}/${route}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(signedIn ? { "X-Test-Auth-Mode": "customer" } : {})
            },
            body: JSON.stringify({
              customerName: "Test customer",
              joinChannel,
              turnstileToken: token,
              userId: "untrusted-body-user"
            })
          });
          assert.equal(response.status, expectedStatus);
          assert.deepEqual(verifiedTokens, expectVerification ? [token] : []);
          assert.deepEqual(admitted, expectedStatus === 201 ? [{ route, joinChannel }] : []);
          if (expectedStatus === 400) assert.match((await response.json()).message, /security check/);
        }
      }
    }
  } finally { await stopServer(server); }
});

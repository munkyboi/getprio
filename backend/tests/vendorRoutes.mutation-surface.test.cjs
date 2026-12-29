const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const fs = require("node:fs");
const path = require("node:path");

test("vendor entitlements endpoint supports role-safe navigation without exposing billing", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/routes/vendorRoutes.js"), "utf8");
  assert.match(
    source,
    /"\/tenant\/:tenantSlug\/entitlements"[\s\S]*?"tenant\.queue\.read"[\s\S]*?getTenantEntitlements\(tenant\._id\)/
  );
  assert.doesNotMatch(
    source.match(/"\/tenant\/:tenantSlug\/entitlements"[\s\S]*?\n\);/)?.[0] || "",
    /getBillingOverview/
  );
});

test("default profile theme saves do not fall back to the primary location", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/routes/vendorRoutes.js"), "utf8");
  assert.match(
    source,
    /const requestedLocationSlug = normalizeRequestText\(req\.query\.location\);\s+const location = requestedLocationSlug\s+\? await getLocationForTenant\(tenant, requestedLocationSlug\)\s+: null;/
  );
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
    } catch {}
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

async function startServer(router) {
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error, _req, res, _next) => {
    console.error(error);
    res.status(error.statusCode || 500).json({ message: error.message || "Unexpected server error." });
  });
  const server = await new Promise((resolve) => {
    const nextServer = app.listen(0, () => resolve(nextServer));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}/api` };
}

test("vendor routes queue mutations invoke the queue service helpers", async () => {
  const calls = [];
  const router = requireWithMocks("../src/routes/vendorRoutes.js", {
    "../middleware/auth": {
      authenticate: (req, _res, next) => {
        req.user = { _id: "user-1", roles: ["vendor"], tenantMemberships: [{ tenantId: "tenant-1", role: "owner" }] };
        next();
      },
      maybeAuthenticate: (_req, _res, next) => next(),
      userHasTenantAccess: () => true,
      assertTenantPermission: () => {}
    },
    "../repositories/tenants": {
      findTenantBySlug: async () => ({ _id: "tenant-1", slug: "demo" })
    },
    "../repositories/storeLocations": {
      findLocationByTenantAndSlug: async () => ({ _id: "location-1", slug: "main" }),
      findPrimaryLocationByTenantId: async () => ({ _id: "location-1", slug: "main" }),
      listHoursByLocationId: async () => [],
      listLocationsByTenantId: async () => []
    },
    "../services/billingService": {
      getBillingOverview: async () => ({})
    },
    "../services/storeHoursService": {
      assertLocationOpenForCustomerJoin: async () => {
        calls.push(["assertLocationOpenForCustomerJoin"]);
      }
    },
    "../services/queueService": {
      createTicket: async () => ({ ticket: { _id: "ticket-1", ticketNumber: "A001", lookupCode: "LOOKUP1", status: "waiting" }, snapshot: { ok: true } }),
      getQueueSnapshot: async () => ({ ok: true }),
      openQueueDay: async (...args) => {
        calls.push(["openQueueDay", args]);
        return { ok: true };
      },
      extendQueueDay: async (...args) => {
        calls.push(["extendQueueDay", args]);
        return { ok: true };
      },
      callNextTicket: async (...args) => {
        calls.push(["callNextTicket", args]);
        return { ticket: { _id: "ticket-1", ticketNumber: "A001", status: "called" },
          reservation: { id: "reservation-9", state: "protected", poolId: "pool-2", units: 1,
            startsAt: "2026-10-15T02:00:00.000Z", endsAt: "2026-10-15T03:00:00.000Z" }, snapshot: { ok: true } };
      },
      confirmCurrentTicket: async (...args) => {
        calls.push(["confirmCurrentTicket", args]);
        return { ticket: { _id: "ticket-1", ticketNumber: "A001", status: "called" }, snapshot: { ok: true } };
      },
      updateCurrentTicketStatus: async (...args) => {
        calls.push(["updateCurrentTicketStatus", args]);
        return { ticket: { _id: "ticket-2", ticketNumber: "A002", status: "served" }, snapshot: { ok: true } };
      },
      closeQueueDay: async () => ({ ok: true }),
      reopenQueueDay: async () => ({ ok: true }),
      pauseQueueDay: async () => ({ ok: true }),
      resumeQueueDay: async () => ({ ok: true }),
      restoreSkippedTicket: async (...args) => {
        calls.push(["restoreSkippedTicket", args]);
        return { ticket: { _id: "ticket-3", ticketNumber: "A003", status: "waiting" }, snapshot: { ok: true } };
      },
      publishSnapshot: async () => {}
    },
    "../services/bookingService": {
      updateVendorBookingStatus: async () => ({ _id: "booking-1", reference: "BKG-1", locationSlug: "main" }),
      createVendorPaymentProofAccess: async () => ({ access: { url: "https://proof.example" } }),
      verifyVendorBookingPayment: async () => ({ _id: "booking-1", reference: "BKG-1", locationSlug: "main" }),
      rejectVendorBookingPayment: async () => ({ _id: "booking-1", reference: "BKG-1", locationSlug: "main" }),
      rescheduleVendorBooking: async () => ({ _id: "booking-1", reference: "BKG-1", locationSlug: "main" }),
      listVendorBookingRescheduleSlots: async ({ tenant, bookingId, date }) => {
        calls.push(["listVendorBookingRescheduleSlots", [tenant, bookingId, date]]);
        return [
          {
            startAt: "2026-06-24T01:00:00.000Z",
            endAt: "2026-06-24T01:30:00.000Z",
            remainingCapacity: 1,
            isAvailable: true
          }
        ];
      },
      checkInVendorBooking: async () => ({ booking: { _id: "booking-1", reference: "BKG-1", locationSlug: "main" }, ticket: { ticketNumber: "A100" } }),
      markVendorBookingNoShow: async () => ({ _id: "booking-1", reference: "BKG-1", locationSlug: "main" })
    },

    "../repositories/bookings": {
      listBookingsForTenant: async () => ({ bookings: [], totalItems: 0 }),
      findBookingById: async (bookingId) => ({
        _id: String(bookingId),
        reference: "BKG-DETAIL",
        tenantId: "tenant-1",
        tenantName: "Demo Tenant",
        tenantSlug: "demo",
        locationId: "location-1",
        locationName: "Main",
        locationSlug: "main",
        serviceId: "service-1",
        serviceName: "Consultation",
        serviceSlug: "consultation",
        serviceManualPaymentRequired: false,
        servicePriceAmountCents: 0,
        serviceCurrency: "PHP",
        servicePriceDisplay: "Free",
        bookingQuantity: 1,
        groupFundedBookingId: null,
        bookingPaymentSource: "standard",
        groupFundedCampaign: null,
        customerUserId: null,
        customerName: "Alex",
        customerEmail: "alex@example.com",
        customerPhone: "",
        scheduledStartAt: new Date("2026-06-23T08:00:00.000Z"),
        scheduledEndAt: new Date("2026-06-23T08:30:00.000Z"),
        status: "pending",
        notes: "Test booking",
        paymentReference: "",
        paymentStatus: "unpaid",
        paymentProofObjectKey: null,
        paymentProofFileName: "",
        paymentProofContentType: "",
        paymentProofSizeBytes: null,
        paymentProofUploadedAt: null,
        paymentVerifiedAt: null,
        paymentVerifiedByUserId: null,
        paymentRejectedAt: null,
        paymentRejectedByUserId: null,
        paymentRejectionReason: "",
        pendingExpiresAt: null,
        expiredAt: null,
        expirationReason: "",
        notifyByEmail: true,
        notifyBySms: false,
        smsAlertFeePaymentId: "",
        contactVerifiedAt: null,
        contactVerificationChannel: null,
        queueTicketId: null,
        queueTicketNumber: "",
        queueTicketLookupCode: "",
        queueTicketStatus: null,
        checkedInAt: null,
        checkedInByUserId: null,
        noShowAt: null,
        noShowByUserId: null,
        createdAt: new Date("2026-06-23T08:00:00.000Z"),
        updatedAt: new Date("2026-06-23T08:00:00.000Z")
      })
    },
    "../repositories/groupFundedBookings": {
      listCampaignItemsByCampaign: async (campaignId) => {
        assert.equal(campaignId, "campaign-1");
        return [
          {
            _id: "campaign-item-1",
            serviceId: "service-1",
            serviceNameSnapshot: "Court 1",
            serviceSlugSnapshot: "court-1",
            bookingQuantity: 3,
            priceAmountCents: 30000,
            currency: "PHP",
            executionMode: "parallel",
            scheduledStartAt: "2026-06-23T08:00:00.000Z",
            scheduledEndAt: "2026-06-23T11:00:00.000Z",
            sortOrder: 0
          }
        ];
      }
    },
    "../repositories/vendorServices": { listServicesByTenantId: async () => [] },
    "../repositories/vendorAvailability": { listAvailabilityByLocation: async () => ({ blocks: [], exceptions: [] }) },
    "../repositories/serviceCounters": {
      findCounterByLocationAndSlug: async () => ({ _id: "counter-1", slug: "counter-1", name: "Counter 1" }),
      listCountersByLocation: async () => []
    },
    "../repositories/users": { listUsersByTenantId: async () => [] },
    "../repositories/publicBoardThemes": { getResolvedTheme: async () => ({}) },
    "../services/publicBoardThemeUploadService": { createUpload: async () => ({}) , uploadBinary: async () => ({}) },
    "../services/locationPaymentQrUploadService": { uploadBinary: async () => ({}) },
    "../services/storeHoursService": {
      getOpenStatus: async () => ({}),
      assertLocationOpenForCustomerJoin: async () => {
        calls.push(["assertLocationOpenForCustomerJoin"]);
      }
    },
    "pdfkit": function PDFDocument() {},
    "../utils/pagination": { parsePaginationParams: () => ({ page: 1, pageSize: 10 }), formatPaginationMetadata: () => ({}) }
  });

  const { server, baseUrl } = await startServer(router);
  try {
    const openRes = await fetch(`${baseUrl}/tenant/demo/queue/open?location=main`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: 1 })
    });
    assert.equal(openRes.status, 200, await openRes.text());

    const walkInRes = await fetch(`${baseUrl}/tenant/demo/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locationSlug: "main", customerName: "Jane Doe" })
    });
    assert.equal(walkInRes.status, 201, await walkInRes.text());

    const extendRes = await fetch(`${baseUrl}/tenant/demo/queue/extend?location=main`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedVersion: 2,
        reason: "serve_remaining_customers"
      })
    });
    assert.equal(extendRes.status, 200, await extendRes.text());

    const pauseRes = await fetch(`${baseUrl}/tenant/demo/queue/pause?location=main`, { method: "POST" });
    assert.equal(pauseRes.status, 200, await pauseRes.text());

    for (const action of ["serve", "skip", "confirm"]) {
      const bodyless = await fetch(`${baseUrl}/tenant/demo/queue/current/${action}?location=main`, { method: "POST" });
      assert.equal(bodyless.status, 400, await bodyless.text());
    }
    const callNextRes = await fetch(`${baseUrl}/tenant/demo/queue/call-next?location=main`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ counterSlug: "counter-1" })
    });
    assert.equal(callNextRes.status, 200);
    const callNextBody = await callNextRes.json();
    assert.deepEqual(callNextBody.ticket.serviceReservation, {
      id: "reservation-9", state: "protected", poolId: "pool-2", units: 1,
      startsAt: "2026-10-15T02:00:00.000Z", endsAt: "2026-10-15T03:00:00.000Z"
    });

    const confirmCurrentRes = await fetch(`${baseUrl}/tenant/demo/queue/current/confirm?location=main`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookupCode: "abcd1234", ticketId: "7", counterSlug: null })
    });
    assert.equal(confirmCurrentRes.status, 200);
    const barcodeToken='QB'+'A'.repeat(32);
    const rotatingRes=await fetch(`${baseUrl}/tenant/demo/queue/current/confirm?location=main`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({barcodeToken:barcodeToken.toLowerCase(),ticketId:"7",counterSlug:null})});
    assert.equal(rotatingRes.status,200);assert.equal(calls.filter(([name])=>name==='confirmCurrentTicket')[1][1][2].barcodeToken,barcodeToken);
    const invalidRes=await fetch(`${baseUrl}/tenant/demo/queue/current/confirm?location=main`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({barcodeToken:'QBbad'})});assert.equal(invalidRes.status,400);


    const restoreRes = await fetch(`${baseUrl}/tenant/demo/queue/tickets/ticket-1/restore?location=main`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookupCode: "LOOKUP1" })
    });
    assert.equal(restoreRes.status, 200);

    const bookingDetailRes = await fetch(`${baseUrl}/tenant/demo/bookings/booking-1?location=main`);
    const bookingDetailText = await bookingDetailRes.text();
    assert.equal(bookingDetailRes.status, 200, bookingDetailText);
    const bookingDetail = JSON.parse(bookingDetailText);
    assert.equal(bookingDetail.booking.id, "booking-1");
    assert.equal(bookingDetail.booking.reference, "BKG-DETAIL");
    assert.equal(bookingDetail.booking.groupFundedCampaign, null);

    const rescheduleSlotsRes = await fetch(`${baseUrl}/tenant/demo/bookings/booking-1/reschedule-slots?date=2026-06-24`);
    const rescheduleSlotsText = await rescheduleSlotsRes.text();
    assert.equal(rescheduleSlotsRes.status, 200, rescheduleSlotsText);
    assert.deepEqual(JSON.parse(rescheduleSlotsText), {
      slots: [
        {
          startAt: "2026-06-24T01:00:00.000Z",
          endAt: "2026-06-24T01:30:00.000Z",
          remainingCapacity: 1,
          isAvailable: true
        }
      ]
    });

    assert.equal(calls.some(([name]) => name === "callNextTicket"), true);
    assert.deepEqual(calls.find(([name]) => name === "confirmCurrentTicket"), [
      "confirmCurrentTicket",
      [
        { _id: "tenant-1", slug: "demo" },
        "ABCD1234",
        {
          location: { _id: "location-1", slug: "main" },
          actorUserId: "user-1",
          actorRole: "vendor",
          source: "vendor_barcode_scan",
          ticketId: "7",
          serviceCounter: null
        }
      ]
    ]);
    assert.equal(calls.some(([name]) => name === "restoreSkippedTicket"), true);
    assert.equal(calls.some(([name]) => name === "openQueueDay"), true);
    assert.equal(calls.some(([name]) => name === "extendQueueDay"), true);
    assert.equal(calls.some(([name]) => name === "assertLocationOpenForCustomerJoin"), true);
    assert.deepEqual(calls.find(([name]) => name === "listVendorBookingRescheduleSlots"), [
      "listVendorBookingRescheduleSlots",
      [{ _id: "tenant-1", slug: "demo" }, "booking-1", "2026-06-24"]
    ]);

    const rejectContributionRes = await fetch(
      `${baseUrl}/tenant/demo/group-funded-campaigns/contributions/contribution-1/reject-payment`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Payment received after target.", refundDisposition: "required" })
      }
    );
    const rejectContributionText = await rejectContributionRes.text();
    assert.equal(rejectContributionRes.status, 404, rejectContributionText);
    assert.equal(calls.some(([name]) => name === "rejectContribution"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("review endpoints block unpaid vendors before accessing reviews", async () => {
  let paid = false;
  let settingsAllowed = true;
  const summaryCalls = [];
  let reviewCalls = 0;
  const listedScopes = [];
  const router = requireWithMocks("../src/routes/vendorRoutes.js", {
    "../middleware/auth": {
      authenticate: (req, _res, next) => { req.user = { _id: "1" }; next(); },
      maybeAuthenticate: (_req, _res, next) => next(),
      userHasTenantAccess: () => true,
      assertTenantPermission: (_user, tenantId, permission) => {
        assert.equal(tenantId, "2");
        assert.equal(permission, "tenant.settings.manage");
        if (!settingsAllowed) throw Object.assign(new Error("Settings permission required"), { statusCode: 403 });
      }
    },
    "../repositories/tenants": { findTenantBySlug: async () => ({ _id: "2", slug: "demo" }) },
    "../services/billingService": { assertPaidReviewAccess: async tenantId => {
      assert.equal(tenantId, "2");
      if (!paid) throw Object.assign(new Error("Paid plan required"), { statusCode: 403 });
    } },
    "../repositories/ratings": {
      getVendorAggregate: async (...scope) => { summaryCalls.push(scope); return { average: 4.3, count: 11 }; },
      listVendorReviews: async (...scope) => { reviewCalls++; listedScopes.push(scope); return []; },
      setReviewVisibility: async () => { reviewCalls++; return { id: "1", public_visible: false }; }
    },
    "../services/ratingService": { replyToVendorReview: async () => { reviewCalls++; return { id: "1" }; } }
  });
  const { server, baseUrl } = await startServer(router);
  try {
    const requests = [
      ["GET", "/tenant/demo/ratings", undefined],
      ["GET", "/tenant/demo/ratings/summary", undefined],
      ["PATCH", "/tenant/demo/ratings/1", { visible: false }],
      ["POST", "/tenant/demo/vendor-reviews/1/reply", { reply: "Thank you" }]
    ];
    for (const [method, route, body] of requests) {
      const response = await fetch(baseUrl + route, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
      assert.equal(response.status, 403);
    }
    assert.equal(reviewCalls, 0);
    assert.deepEqual(summaryCalls, []);
    paid = true;
    settingsAllowed = false;
    assert.equal((await fetch(baseUrl + "/tenant/demo/ratings/summary")).status, 403);
    assert.deepEqual(summaryCalls, []);
    settingsAllowed = true;
    for (const [method, route, body] of requests) {
      const response = await fetch(baseUrl + route, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
      assert.equal(response.status, 200);
    }
    assert.equal(reviewCalls, 3);
    const overall = await fetch(baseUrl + "/tenant/demo/ratings/summary?q=absent&stars=1&visibility=hidden&page=9");
    assert.equal(overall.status, 200);
    assert.deepEqual(await overall.json(), { rating: { average: 4.3, count: 11 } });
    assert.deepEqual(summaryCalls, [["2"], ["2"]]);
    const scoped = await fetch(baseUrl + "/tenant/demo/ratings?page=2&pageSize=12&q=%20Mesa%20&stars=5&visibility=moderated&sort=oldest");
    assert.equal(scoped.status, 200);
    assert.deepEqual(await scoped.json(), { reviews: [], page: 2, hasMore: false });
    assert.deepEqual(listedScopes.at(-1), ["2", 13, 12, { search: "Mesa", stars: 5, visibility: "moderated", sort: "oldest" }]);
    for (const query of ["stars=0", "stars=2&stars=3", "visibility=private", "sort=latest", "q=a&q=b", "q=" + "a".repeat(121)]) {
      const invalid = await fetch(baseUrl + "/tenant/demo/ratings?" + query);
      assert.equal(invalid.status, 400, query);
    }
    assert.equal(reviewCalls, 4);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("staff deletion delegates server-owned scope and preserves 204 and access errors", async () => {
  const calls = [];
  let role = "owner";
  let failure = null;
  const router = requireWithMocks("../src/routes/vendorRoutes.js", {
    "../middleware/auth": {
      authenticate: (req, _res, next) => { req.user = {_id:"1",tenantMemberships:[{tenantId:"7",role,isActive:true}]}; next(); },
      maybeAuthenticate: (_req,_res,next) => next(), userHasTenantAccess: () => true,
      assertTenantPermission: (_user,tenantId,permission) => { assert.equal(tenantId,"7"); assert.equal(permission,"tenant.staff.manage"); }
    },
    "../repositories/tenants": {findTenantBySlug: async () => ({_id:"7",slug:"demo"})},
    "../services/staffRemovalResourceService": {remove: async context => {calls.push(context); if(failure) throw Object.assign(new Error("Denied after wait"),{statusCode:failure});}}
  });
  const {server,baseUrl} = await startServer(router);
  try {
    const remove = id => fetch(`${baseUrl}/tenant/demo/staff/${id}`,{method:"DELETE"});
    assert.equal((await remove("2")).status,204);
    assert.deepEqual(calls[0],{tenant:{_id:"7",slug:"demo"},userId:"2",actorId:"1"});
    failure=403; assert.equal((await remove("2")).status,403);
    failure=404; assert.equal((await remove("2")).status,404);
    assert.equal((await remove("1")).status,400);
    role="admin"; assert.equal((await remove("2")).status,403);
    assert.equal(calls.length,3);
  } finally {server.close();}
});

test("History and both downloads preserve tenant reports permission, branch scope and export entitlements", async () => {
  let permitted = false;
  let csvExport = false;
  const reads = [];
  const fixture = {
    _id: "9", ticketNumber: "FIX009", customerName: "Fixture customer", status: "served",
    joinedAt: "2026-12-28T03:00:00.000Z", serviceStartedAt: "2026-12-28T03:30:00.000Z",
    servedAt: "2026-12-28T04:00:00.000Z", updatedAt: "2026-12-28T04:00:00.000Z",
    queueWaitSeconds: 1800, serviceDurationSeconds: 1800, completedByName: "Fixture Staff", serviceEndedByUserId: "private-id"
  };
  const router = requireWithMocks("../src/routes/vendorRoutes.js", {
    "../middleware/auth": {
      authenticate: (req, _res, next) => { req.user = { _id: "1" }; next(); },
      maybeAuthenticate: (_req, _res, next) => next(),
      userHasTenantAccess: () => true,
      assertTenantPermission: (_user, tenantId, permission) => {
        assert.equal(tenantId, "2");
        assert.equal(permission, "tenant.reports.read");
        if (!permitted) throw Object.assign(new Error("Reports permission required"), { statusCode: 403 });
      }
    },
    "../repositories/tenants": { findTenantBySlug: async () => ({ _id: "2", slug: "demo", name: "Fixture business" }) },
    "./vendorRouteHelpers": { ...require("../src/routes/vendorRouteHelpers"), getLocationForTenant: async (tenant, slug) => {
      assert.equal(tenant._id, "2");
      assert.equal(slug, "branch");
      return { _id: "7", slug, timezone: "Asia/Manila" };
    } },
    "../repositories/tickets": {
      listVendorHistoryTickets: async (...args) => { reads.push(["detail", ...args]); return [fixture]; },
      listHistoryTickets: async (...args) => { reads.push(["legacy", ...args]); return [fixture]; }
    },
    "../services/billingService": {
      getTenantEntitlements: async () => ({
        historyDays: 30, historyLabel: "Last 30 days", csvExport, pdfExport: true,
        allowedHistoryExportRanges: ["today", "week"]
      })
    }
  });

  const { server, baseUrl } = await startServer(router);
  const getHistory = (suffix = "") => fetch(`${baseUrl}/tenant/demo/history${suffix}`);
  try {
    assert.equal((await getHistory("?location=branch")).status, 403);
    const download = (format, range = "week", columns = "") =>
      getHistory(`/export?location=branch&range=${range}&format=${format}${columns}`);
    assert.equal((await download("pdf")).status, 403);
    permitted = true;
    assert.equal((await download("csv")).status, 403);
    assert.equal((await download("pdf", "month")).status, 403);
    assert.equal((await download("unknown")).status, 400);
    for (const invalid of ["", "ticket,ticket", "foo", "ticket,"]) {
      assert.equal((await download("pdf", "week", `&columns=${invalid}`)).status, 400);
    }
    assert.equal((await download("pdf", "week", "&columns=ticket&columns=updated")).status, 400);
    assert.equal(reads.length, 0);

    const listed = await getHistory("?location=branch&limit=75");
    assert.equal(listed.status, 200);
    const { historyDays, tickets: [ticket] } = await listed.json();
    assert.equal(historyDays, 30);
    assert.equal(ticket.queueWaitSeconds, 1800);
    assert.equal(ticket.completedByName, "Fixture Staff");
    assert.equal(Object.hasOwn(ticket, "serviceEndedByUserId"), false);
    assert.deepEqual(reads[0], ["detail", "2", { limit: 50, historyDays: 30, locationId: "7" }]);
    csvExport = true;
    const legacy = await download("csv");
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.text()).split("\n")[0], '"Ticket","Customer","Status","Updated"');
    const csv = await download("csv", "week", "&columns=ticket,serviceDuration,completedBy");
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type"), /^text\/csv/);
    assert.equal(csv.headers.get("content-disposition"), 'attachment; filename="demo-week-history.csv"');
    assert.equal(await csv.text(), '"Ticket","Service duration (seconds)","Completed by"\n"FIX009","1800","Fixture Staff"');
    const pdf = await download("pdf", "week", "&columns=completedBy");
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal(pdf.headers.get("content-disposition"), 'attachment; filename="demo-week-history.pdf"');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");
    const exportRead = { limit: 500, historyDays: 7, dateKey: undefined, locationId: "7" };
    assert.deepEqual(reads.slice(1), [["legacy", "2", exportRead], ["detail", "2", exportRead], ["detail", "2", exportRead]]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

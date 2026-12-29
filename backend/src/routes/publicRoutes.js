const queueJourneyProjection = require("../services/queueJourneyPublicProjection");
const { getPublicImageUploadPolicy } = require("../services/imageUploadPolicy");
const { isValidContactEmail } = require("../utils/email");
const businessCategories = require("../repositories/businessCategories");
const platformHelpCenter = require("../repositories/platformHelpCenter");
const express = require("express");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const tenantRepository = require("../repositories/tenants");
const storeLocationRepository = require("../repositories/storeLocations");
const publicBoardThemeRepository = require("../repositories/publicBoardThemes");
const vendorServiceRepository = require("../repositories/vendorServices");
const locationServiceRepository = require("../repositories/locationServices");
const ticketRepository = require("../repositories/tickets");
const asyncHandler = require("../middleware/asyncHandler");
const { maybeAuthenticate, revalidateAuthenticatedUser } = require("../middleware/auth");
const { moderatePublicText } = require("../middleware/moderatePublicText");
const queueEvents = require("../services/queueEvents");
const maintenanceEvents = require("../services/platformMaintenanceEvents");
const platformMaintenanceService = require("../services/platformMaintenanceService");
const turnstileService = require("../services/turnstileService");
const queueJoinOtpService = require("../services/queueJoinOtpService");
const queueJoinPaymentService = require("../services/queueJoinPaymentService");
const queueJoinPaymentRepository = require("../repositories/queueJoinPayments");
const queueFeeService = require("../services/queueFeeService");
const bookingService = require("../services/bookingService");
const bookingOtpService = require("../services/bookingOtpService");
const bookingSmsAlertPaymentService = require("../services/bookingSmsAlertPaymentService");

const ratingRepository = require("../repositories/ratings");
const storeHoursService = require("../services/storeHoursService");
const notificationService = require("../services/notificationService");
const platformRepository = require("../repositories/platform");
const customerTicketAccess = require("../services/customerTicketAccess");
const {
  getQueueSnapshot,
  cancelTicket
} = require("../services/queueService");
const { normalizePhilippineMobileNumber } = require("../utils/phone");
const entitlementAdmissionService = require("../services/entitlementAdmissionService");

const { discoverySnapshot, trackingSnapshot, ownedTicketTrackingSnapshot } = require("../services/queueBoardProjection");
const { assertPublicJoinFlowSupported } = require("../services/publicQueueAdmission");
const router = express.Router();
router.get('/maintenance', asyncHandler(async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json(await platformMaintenanceService.publicStatus());
}));
router.get('/maintenance/stream', asyncHandler(async (req, res) => {
  const release = maintenanceEvents.acquire(ipKeyGenerator(req.ip || req.socket.remoteAddress || 'unknown'));
  if (!release) return res.status(429).set('Retry-After', '30').set('Cache-Control', 'no-store')
    .json({ message: 'Too many maintenance streams. Please try again later.' });

  let closed = false;
  let ready = false;
  let lastRevision = null;
  let pending = null;
  let heartbeat = null;
  let unsubscribe = () => {};
  const cleanup = (end = true) => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe();
    release();
    if (end && !res.writableEnded) res.end();
  };
  const write = (chunk) => {
    if (closed || res.writableLength > 16_384 || !res.write(chunk)) cleanup();
  };
  const send = (status) => {
    const revision = String(status.revision);
    if (lastRevision !== null && BigInt(revision) <= BigInt(lastRevision)) return;
    lastRevision = revision;
    const publicStatus = { revision, enabled: status.enabled, forceScreen: status.forceScreen, message: status.message };
    write(`event: maintenance\ndata: ${JSON.stringify(publicStatus)}\n\n`);
  };
  const onStatus = (status) => {
    if (!ready) {
      if (!pending || BigInt(status.revision) > BigInt(pending.revision)) pending = status;
    } else send(status);
  };

  res.once('close', cleanup);
  try {
    unsubscribe = maintenanceEvents.subscribe(onStatus);
    const initial = await platformMaintenanceService.publicStatus();
    if (closed) return;
    res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    send(initial);
    if (closed) return;
    ready = true;
    if (pending) send(pending);
    if (closed) return;
    heartbeat = setInterval(() => { write(`event: heartbeat\ndata: ${Date.now()}\n\n`); }, 25_000);
    heartbeat.unref?.();
  } catch (error) {
    cleanup(false);
    throw error;
  }
}));
router.get("/upload-policy", asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await getPublicImageUploadPolicy());
}));
router.get("/business-categories", asyncHandler(async (_req, res) => res.json({ items: await businessCategories.list() })));
router.get("/help-center", asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  return res.json(await platformHelpCenter.getPublished());
}));
const enterpriseInquiryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  message: { message: "Too many Enterprise inquiries. Please try again later." }
});
const queueTicketReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.user?._id || "anonymous"}:${ipKeyGenerator(req.ip)}`,
  message: { message: "Too many queue status requests. Please try again later." }
});
router.use(moderatePublicText);

router.get(
  "/vendors/:tenantSlug/ratings",
  asyncHandler(async (req, res) => {
    const tenant = await tenantRepository.findTenantBySlug(req.params.tenantSlug, { activeOnly: true });
    if (!tenant) { const error = new Error("Vendor not found."); error.statusCode = 404; throw error; }
    if (!tenant.publicProfileEnabled || tenant.vendorApprovalStatus !== 'approved') return res.status(404).json({ message: "Vendor not found." });
    const { parsePaginationParams, formatPaginationMetadata } = require("../utils/pagination");
    const { page, pageSize, offset } = parsePaginationParams(req.query);
    const [rating, reviews, total] = await Promise.all([ratingRepository.getVendorAggregate(tenant._id), ratingRepository.listPublicVendorReviews(tenant._id, pageSize, offset), ratingRepository.countPublicVendorReviews(tenant._id)]);
    res.json({ rating, reviews, pagination: formatPaginationMetadata(total, page, pageSize) });
  })
);

function formatPublicVendorService(service) {
  return {
    name: service.name,
    slug: service.slug,
    description: service.description,
    durationMinutes: service.durationMinutes,
    imageUrl: service.imageUrl || "",
    allowBookingQuantity: service.allowBookingQuantity,
    bookingQuantityLabel: service.bookingQuantityLabel,
    bookingQuantityMin: service.bookingQuantityMin ?? 1,
    bookingQuantityMax: service.bookingQuantityMax ?? 24,
    manualPaymentRequired: service.manualPaymentRequired,
    priceAmountCents: service.priceAmountCents,
    pricingBasis: service.pricingBasis,
    currency: service.currency,
    priceDisplay: service.priceDisplay
  };
}

function validPublicTimezone(value) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const timezone = value.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return timezone;
  } catch {
    return undefined;
  }
}

async function attachPublicVendorDetails(vendor) {
  const tenant = await tenantRepository.findTenantBySlug(vendor.slug, { activeOnly: true });
  const capabilities = tenant
    ? await entitlementAdmissionService.resolvePublicCapabilities(tenant._id)
    : { queue: false, booking: false, campaigns: false, branding: false };
  const primaryLocation = vendor.location.slug && tenant
    ? await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, vendor.location.slug)
    : null;
  const publicBoardTheme = tenant && capabilities.branding
    ? await publicBoardThemeRepository.getResolvedTheme(tenant._id, primaryLocation?._id)
    : null;
  const businessProfileTheme = tenant
    ? await publicBoardThemeRepository.getResolvedTheme(tenant._id, undefined, { mediaOnly: true })
    : null;
  const services = tenant && capabilities.booking
    ? (await vendorServiceRepository.listServicesByTenantId(tenant._id))
        .filter((service) => service.isActive)
        .map(formatPublicVendorService)
    : [];
  const locationServices = tenant && capabilities.booking
    ? (await locationServiceRepository.listLocationServicesByTenantId(tenant._id))
        .filter((item) => item.isActive)
        .map((item) => ({
          id: item._id,
          tenantId: item.tenantId,
          locationId: item.locationId,
          serviceId: item.serviceId,
          capacity: item.capacity,
          isActive: item.isActive,
          sortOrder: item.sortOrder,
          priceAmountCents: item.priceAmountCents,
          priceDisplay: item.priceDisplay,
          imageUrl: item.imageUrl || "",
          createdAt: item.createdAt,
          updatedAt: item.updatedAt
        }))
        .filter((item) =>
          services.some((service) => String(service._id) === String(item.serviceId) && service.isActive)
        )
    : [];
  const locations = tenant
    ? await Promise.all(vendor.locations.map(async (location) => {
        const fullLocation = await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, location.slug);
        const timezone = validPublicTimezone(fullLocation?.timezone);
        const openStatus = fullLocation
          ? await storeHoursService.getOpenStatus({ ...fullLocation, timezone }, { hours: location.hours })
          : null;

        return {
          ...location,
          timezone,
          contactEmail: fullLocation?.contactEmail || "",
          contactPhone: fullLocation?.contactPhone || "",
          openStatus: openStatus
            ? { isOpen: openStatus.isOpen, summary: openStatus.summary }
            : undefined
        };
      }))
    : vendor.locations;

  const {
    contactEmail: _legacyTenantContactEmail,
    contactPhone: _legacyTenantContactPhone,
    ...publicVendor
  } = vendor;

  return {
    ...publicVendor,
    capabilities,
    locations,
    services,
    locationServices,
    publicBoardTheme,
    businessProfileTheme
  };
}

router.get(
  "/vendors",
  asyncHandler(async (req, res) => {
    const rawCategories = req.query.category === undefined ? [] : [req.query.category].flat();
    if (rawCategories.length > 20 || rawCategories.some((value) => typeof value !== "string" || !value.trim() || value.trim().length > 100)) {
      return res.status(400).json({ message: "Choose valid categories." });
    }
    const paginate = req.query.paginate === "1";
    const rawCursor = req.query.cursor;
    const maxPageOffset = 2_147_483_647;
    if (paginate && rawCursor !== undefined && (
      typeof rawCursor !== "string" || !/^(0|[1-9][0-9]{0,9})$/.test(rawCursor) || Number(rawCursor) > maxPageOffset
    )) {
      return res.status(400).json({ message: "Choose a valid vendor page." });
    }
    const pageOffset = paginate && typeof rawCursor === "string" ? Number(rawCursor) : 0;
    const requestedLimit = paginate ? Number(req.query.limit) : 0;
    const pageLimit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 50) : 24;
    const vendors = await tenantRepository.listPublicVendorProfiles({
      search: req.query.search,
      limit: paginate ? pageLimit : req.query.limit,
      categories: rawCategories.map((value) => value.trim().toLowerCase()),
      ...(paginate ? { pageOffset } : {})
    });
    const scanned = paginate ? vendors.slice(0, pageLimit) : vendors;
    const discoverableVendors = (
      await Promise.all(scanned.map(async ({ _id, ...vendor }) =>
        (await entitlementAdmissionService.canDiscover(_id)) ? vendor : null
      ))
    ).filter(Boolean);
    const vendorsWithDetails = await Promise.all(
      discoverableVendors.map((vendor) => attachPublicVendorDetails(vendor))
    );
    if (paginate) {
      // Advance past scanned candidates even if no entry in this window can be shown.
      const nextOffset = pageOffset + scanned.length;
      return res.json({
        vendors: vendorsWithDetails,
        nextCursor: vendors.length > pageLimit && nextOffset <= maxPageOffset ? String(nextOffset) : null
      });
    }
    res.json({ vendors: vendorsWithDetails });
  })
);

router.get(
  "/vendors/:tenantSlug",
  asyncHandler(async (req, res) => {
    const vendor = await tenantRepository.findPublicVendorProfileBySlug(
      String(req.params.tenantSlug).toLowerCase()
    );

    if (!vendor) {
      const error = new Error("Vendor not found.");
      error.statusCode = 404;
      throw error;
    }

    res.json({
      vendor: await attachPublicVendorDetails(vendor)
    });
  })
);

router.get(
  "/vendors/:tenantSlug/locations/:locationSlug/services",
  asyncHandler(async (req, res) => {
    const tenant = await getPublicBookableTenant(req.params.tenantSlug);
    await entitlementAdmissionService.admit({ tenantId: tenant._id, featureKey: "booking" });
    const location = await storeLocationRepository.findLocationByTenantAndSlug(
      tenant._id,
      String(req.params.locationSlug).toLowerCase()
    );

    if (!location || !location.isActive) {
      const error = new Error("Location not found.");
      error.statusCode = 404;
      throw error;
    }

    const locationServices = await locationServiceRepository.listLocationServicesByLocationId(tenant._id, location._id);
    const services = await vendorServiceRepository.listServicesByTenantId(tenant._id);

    res.json({
      services: locationServices
        .filter((item) => item.isActive)
        .map((item) => {
          const service = services.find((entry) => String(entry._id) === String(item.serviceId));
          return service && service.isActive
            ? {
                ...formatPublicVendorService(service),
                capacity: item.capacity,
                locationServiceId: item._id,
                priceAmountCents: item.priceAmountCents ?? service.priceAmountCents,
                priceDisplay: item.priceDisplay || service.priceDisplay
              }
            : null;
        })
        .filter(Boolean)
    });
  })
);

router.post(
  "/vendors/:tenantSlug/locations/:locationSlug/composed-slots",
  asyncHandler(async (req, res) => {
    const result = await bookingService.evaluateComposedBookingSlots({
      tenantSlug: req.params.tenantSlug,
      locationSlug: req.params.locationSlug,
      date: req.body?.date,
      executionMode: req.body?.executionMode,
      items: req.body?.items,
      includeGroupFundedHolds: Boolean(req.body?.includeGroupFundedHolds)
    });
    res.json(projectPublicResult(result));
  })
);

router.get(
  "/vendors/:tenantSlug/locations/:locationSlug/services/:serviceSlug/slots",
  asyncHandler(async (req, res) => {
    const slots = await bookingService.listBookingSlots({
      tenantSlug: req.params.tenantSlug,
      locationSlug: req.params.locationSlug,
      serviceSlug: req.params.serviceSlug,
      date: req.query.date,
      bookingQuantity: req.query.bookingQuantity
    });

    res.json({ slots });
  })
);

async function getPublicBookableTenant(tenantSlug) {
  const tenant = await tenantRepository.findTenantBySlug(String(tenantSlug).toLowerCase(), {
    activeOnly: true
  });

  if (!tenant || !tenant.publicProfileEnabled || tenant.vendorApprovalStatus !== "approved") {
    const error = new Error("Vendor not found.");
    error.statusCode = 404;
    throw error;
  }

  return tenant;
}

router.get(
  "/vendors/:tenantSlug/booking-sms-fee",
  asyncHandler(async (req, res) => {
    const tenant = await getPublicBookableTenant(req.params.tenantSlug);
    const queueFee = await bookingSmsAlertPaymentService.getBookingSmsFeeForTenant(tenant._id);
    res.json({ queueFee });
  })
);

router.post(
  "/vendors/:tenantSlug/booking-otp",
  maybeAuthenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getPublicBookableTenant(req.params.tenantSlug);
    const payload = {
      ...(req.body || {}),
      tenantSlug: tenant.slug,
      customerName: req.body.customerName || req.user?.name,
      customerEmail: req.body.customerEmail || req.user?.email,
      customerPhone: req.body.customerPhone || req.user?.phone
    };
    const otp = await bookingOtpService.requestBookingOtp({
      tenant,
      payload,
      channel: req.body.channel
    });

    res.status(201).json(otp);
  })
);

router.post(
  "/vendors/:tenantSlug/booking-otp/:otpId/resend",
  asyncHandler(async (req, res) => {
    const tenant = await getPublicBookableTenant(req.params.tenantSlug);
    const otp = await bookingOtpService.resendBookingOtp({
      tenant,
      otpId: req.params.otpId
    });

    res.status(201).json(otp);
  })
);

router.post(
  "/vendors/:tenantSlug/booking-otp/verify",
  asyncHandler(async (req, res) => {
    const tenant = await getPublicBookableTenant(req.params.tenantSlug);
    const result = await bookingOtpService.verifyBookingOtp({
      tenant,
      otpId: req.body.otpId,
      code: req.body.code
    });

    res.json(projectPublicResult(result));
  })
);

router.post(
  "/vendors/:tenantSlug/booking-sms-payments",
  asyncHandler(async (req, res) => {
    const tenant = await getPublicBookableTenant(req.params.tenantSlug);
    const result = await bookingSmsAlertPaymentService.createBookingSmsCheckout({
      tenant,
      bookingVerificationToken: req.body.bookingVerificationToken
    });

    res.status(result.requiresPayment ? 201 : 200).json(result);
  })
);

router.post(
  "/vendors/:tenantSlug/booking-sms-payments/:paymentId/sync",
  asyncHandler(async (req, res) => {
    const tenant = await getPublicBookableTenant(req.params.tenantSlug);
    const result = await bookingSmsAlertPaymentService.syncBookingSmsPayment({
      tenant,
      paymentId: req.params.paymentId
    });

    res.json(projectPublicResult(result));
  })
);

async function getTenantOrThrow(tenantSlug) {
  const tenant = await tenantRepository.findTenantBySlug(String(tenantSlug).toLowerCase(), {
    activeOnly: true
  });

  if (!tenant) {
    const error = new Error("Tenant not found.");
    error.statusCode = 404;
    throw error;
  }

  return tenant;
}

async function getLocationOrPrimary(tenant, locationSlug) {
  if (locationSlug) {
    const location = await storeLocationRepository.findLocationByTenantAndSlug(
      tenant._id,
      locationSlug
    );
    if (!location || !location.isActive) {
      const error = new Error("Location not found.");
      error.statusCode = 404;
      throw error;
    }
    return location;
  }

  const location = await storeLocationRepository.findPrimaryLocationByTenantId(tenant._id);
  if (!location) {
    const error = new Error("Location not found.");
    error.statusCode = 404;
    throw error;
  }
  return location;
}

function getRequestIp(req) {
  return (
    req.headers["cf-connecting-ip"] ||
    String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.ip
  );
}

async function verifyJoinTurnstileIfNeeded(req, joinChannel) {
  if (req.user && joinChannel !== "qr") {
    return;
  }

  const verification = await turnstileService.verifyTurnstileToken({
    token: req.body.turnstileToken,
    remoteIp: getRequestIp(req)
  });

  if (!verification.success) {
    const error = new Error("Verification failed. Please retry the security check.");
    error.statusCode = 400;
    throw error;
  }
}

function assertQueueTicketDetailsAccess(req, ticket) {
  if (!ticket?.userId) {
    return;
  }

  if (!req.user) {
    const error = new Error("Authentication required.");
    error.statusCode = 401;
    throw error;
  }

  if (!customerTicketAccess.userOwnsTicket(req.user, ticket)) {
    const error = new Error("You do not have permission to view this queue ticket.");
    error.statusCode = 403;
    throw error;
  }
}

function projectPublicResult(result) {
  return result?.snapshot ? { ...result, snapshot: trackingSnapshot(result.snapshot) } : result;
}

function withoutStaffServiceTiming(snapshot) {
  return trackingSnapshot(snapshot);
}

async function readCurrentQueueScope(tenant, location) {
  const currentTenant = await getTenantOrThrow(tenant.slug);
  if (String(currentTenant._id) !== String(tenant._id)) {
    const error = new Error("Tenant not found.");
    error.statusCode = 404;
    throw error;
  }
  const currentLocation = await storeLocationRepository.findLocationByTenantAndSlug(
    currentTenant._id,
    location.slug
  );
  if (!currentLocation || !currentLocation.isActive
    || String(currentLocation._id) !== String(location._id)) {
    const error = new Error("Location not found.");
    error.statusCode = 404;
    throw error;
  }
  return { currentTenant, currentLocation };
}

async function readTrackingTicket(req, tenantId, lookupCode, { locationId, revalidate = false } = {}) {
  const ticket = await ticketRepository.findTicketByTenantAndLookupCode(tenantId, lookupCode);
  if (!ticket || String(ticket.tenantId) !== String(tenantId)
    || (locationId != null && String(ticket.locationId) !== String(locationId))) {
    const error = new Error("Queue ticket not found.");
    error.statusCode = 404;
    throw error;
  }
  if (revalidate) await revalidateAuthenticatedUser(req);
  assertQueueTicketDetailsAccess(req, ticket);
  return ticket;
}

async function readTrackingNumberLocation(snapshot, ticket, tenant, locationId) {
  if (!snapshot.stats?.currentTicketNumber || !locationId
    || String(ticket.tenantId) !== String(tenant._id)
    || String(ticket.locationId) !== String(locationId)
    || String(snapshot.focusTicket?.id) !== String(ticket._id)
    || snapshot.location?.id !== String(locationId)) {
    return null;
  }

  const location = await storeLocationRepository.findLocationById(locationId);
  if (String(location?.tenantId) !== String(tenant._id)) return null;
  if (location.isActive === true && location.queueBoardPublic !== true) {
    const currentTenant = await getTenantOrThrow(tenant.slug);
    if (String(currentTenant._id) !== String(tenant._id)) return null;
  }
  return location;
}

async function buildTrackingReadSnapshot(req, snapshot, ticket, tenant, lookupCode, {
  locationId = ticket.locationId,
  revalidate,
  requireTicketLocation = false
} = {}) {
  const ticketSnapshot = await queueJourneyProjection.attach(snapshot, ticket);
  const numberLocation = await readTrackingNumberLocation(snapshot, ticket, tenant, locationId);
  const currentTicket = await readTrackingTicket(req, tenant._id, lookupCode, {
    locationId: requireTicketLocation ? locationId : undefined,
    revalidate
  });
  return ownedTicketTrackingSnapshot(ticketSnapshot, numberLocation, currentTicket, req.user);
}

router.get(
  ["/tenant/:tenantSlug/queue", "/tenant/:tenantSlug/location/:locationSlug/queue"],
  queueTicketReadLimiter,
  maybeAuthenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const location = await getLocationOrPrimary(tenant, req.params.locationSlug);
    const lookupCode = String(req.query.lookupCode || "").trim().toUpperCase();
    const authenticatedAtRead = Boolean(req.user);
    const authorizedJourneyTicket = lookupCode ? await readTrackingTicket(req, tenant._id, lookupCode) : null;

    const snapshot = await getQueueSnapshot(tenant, {
      location,
      lookupCode
    });

    if (lookupCode && !snapshot.focusTicket) {
      const error = new Error("Queue ticket not found.");
      error.statusCode = 404;
      throw error;
    }

    if (lookupCode) {
      res.setHeader("Cache-Control", "no-store");
      res.json(await buildTrackingReadSnapshot(
        req,
        snapshot,
        authorizedJourneyTicket,
        tenant,
        lookupCode,
        { locationId: req.params.locationSlug ? location._id : undefined, revalidate: authenticatedAtRead }
      ));
      return;
    }

    const { currentLocation } = await readCurrentQueueScope(tenant, location);
    res.setHeader("Cache-Control", "no-store");
    res.json(discoverySnapshot(snapshot, currentLocation));
  })
);

function normalizeText(value, maxLength) {
  return String(value || "").trim().slice(0, maxLength);
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function buildJoinPayload(req, tenant, location) {
  const {
    customerName,
    customerEmail,
    customerPhone,
    notifyByEmail,
    notifyBySms,
    notes,
    joinChannel
  } = req.body;
  const normalizedJoinChannel = joinChannel || (req.user ? "online" : "qr");
  if (!["online", "qr"].includes(normalizedJoinChannel)) {
    const error = new Error("Choose an online or QR join channel.");
    error.statusCode = 400;
    throw error;
  }
  const payload = {
    userId: req.user?._id,
    customerName: customerName || req.user?.name,
    customerEmail: customerEmail || req.user?.email,
    customerPhone: normalizePhilippineMobileNumber(customerPhone || req.user?.phone),
    notifyByEmail: Boolean(notifyByEmail),
    notifyBySms: Boolean(notifyBySms),
    joinChannel: normalizedJoinChannel,
    locationSlug: location.slug,
    notes
  };

  if (!payload.customerName) {
    const error = new Error("customerName is required.");
    error.statusCode = 400;
    throw error;
  }

  if (payload.notifyByEmail && !payload.customerEmail) {
    const error = new Error("Enter an email address to receive email queue updates.");
    error.statusCode = 400;
    throw error;
  }

  if (payload.notifyBySms && !payload.customerPhone) {
    const error = new Error("Enter a phone number to receive SMS queue updates.");
    error.statusCode = 400;
    throw error;
  }

  return payload;
}

router.post(
  "/enterprise-inquiries",
  enterpriseInquiryLimiter,
  asyncHandler(async (req, res) => {
    if (normalizeText(req.body.honeypot, 200)) {
      res.status(201).json({ sent: true });
      return;
    }

    const verification = await turnstileService.verifyTurnstileToken({
      token: req.body.turnstileToken,
      remoteIp: getRequestIp(req)
    });
    if (!verification.success) {
      const error = new Error("Verification failed. Please retry the security check.");
      error.statusCode = 400;
      throw error;
    }

    if (typeof req.body.message === "string" && req.body.message.length > 1000) {
      const error = new Error("Message must be 1,000 characters or fewer.");
      error.statusCode = 400;
      throw error;
    }

    const businessName = normalizeText(req.body.businessName, 140);
    const contactName = normalizeText(req.body.contactName, 140);
    const email = normalizeEmail(req.body.email);
    const phone = normalizePhilippineMobileNumber(req.body.phone);
    const message = normalizeText(req.body.message, 1000);

    if (!businessName || !contactName || !isValidContactEmail(email)) {
      const error = new Error("Business name, contact name, and a valid email are required.");
      error.statusCode = 400;
      throw error;
    }

    const settings = await platformRepository.getPlatformSettings();
    const inquiryText = [
      "New GetPrio Enterprise setup inquiry",
      "",
      `Business: ${businessName}`,
      `Contact: ${contactName}`,
      `Email: ${email}`,
      `Phone: ${phone || "Not provided"}`,
      "",
      "Message:",
      message || "No message provided."
    ].join("\n");

    await notificationService.sendEmail({
      to: settings.enterpriseInquiryEmail,
      subject: `Enterprise setup inquiry: ${businessName}`,
      text: inquiryText,
      purpose: "enterprise_inquiry",
      metadata: {
        businessName,
        contactName,
        email,
        phone
      }
    });

    res.status(201).json({ sent: true });
  })
);

router.get(
  "/ticket/:lookupCode",
  queueTicketReadLimiter,
  maybeAuthenticate,
  asyncHandler(async (req, res) => {
    const ticket = await ticketRepository.findTicketByLookupCode(
      String(req.params.lookupCode).toUpperCase()
    );

    if (!ticket) {
      const error = new Error("Ticket not found.");
      error.statusCode = 404;
      throw error;
    }

    assertQueueTicketDetailsAccess(req, ticket);

    const tenant = await tenantRepository.findTenantById(ticket.tenantId);
    const location = ticket.locationId
      ? await storeLocationRepository.findLocationById(ticket.locationId)
      : null;
    const snapshot = await getQueueSnapshot(tenant, {
      lookupCode: ticket.lookupCode,
      location: location || undefined
    });
    res.json((await queueJourneyProjection.attach(snapshot,ticket)).focusTicket);
  })
);

router.post(
  ["/tenant/:tenantSlug/join", "/tenant/:tenantSlug/location/:locationSlug/join"],
  maybeAuthenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const location = await getLocationOrPrimary(tenant, req.params.locationSlug);
    assertPublicJoinFlowSupported(location);
    const payload = buildJoinPayload(req, tenant, location);

    await entitlementAdmissionService.admit({ tenantId: tenant._id, featureKey: "queue" });

    await queueFeeService.assertTenantCanAcceptCustomerJoins(tenant._id);
    await storeHoursService.assertLocationOpenForCustomerJoin(location);
    await verifyJoinTurnstileIfNeeded(req, payload.joinChannel);

    const result = await queueJoinPaymentService.handleDirectJoin({
      tenant,
      payload
    });

    res.status(201).json(projectPublicResult(result));
  })
);

router.post(
  ["/tenant/:tenantSlug/join-otp", "/tenant/:tenantSlug/location/:locationSlug/join-otp"],
  maybeAuthenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const location = await getLocationOrPrimary(tenant, req.params.locationSlug);
    assertPublicJoinFlowSupported(location);
    const payload = buildJoinPayload(req, tenant, location);

    await entitlementAdmissionService.admit({ tenantId: tenant._id, featureKey: "queue" });

    await queueFeeService.assertTenantCanAcceptCustomerJoins(tenant._id);
    await storeHoursService.assertLocationOpenForCustomerJoin(location);
    await verifyJoinTurnstileIfNeeded(req, payload.joinChannel);

    const otp = await queueJoinOtpService.requestJoinOtp({
      tenant,
      payload
    });

    res.status(201).json(otp);
  })
);

router.post(
  ["/tenant/:tenantSlug/join-otp/verify", "/tenant/:tenantSlug/location/:locationSlug/join-otp/verify"],
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const location = await getLocationOrPrimary(tenant, req.params.locationSlug);
    await entitlementAdmissionService.admit({ tenantId: tenant._id, featureKey: "queue" });
    await queueFeeService.assertTenantCanAcceptCustomerJoins(tenant._id);
    await storeHoursService.assertLocationOpenForCustomerJoin(location);
    const payload = await queueJoinOtpService.verifyJoinOtp({
      tenant,
      otpId: req.body.otpId,
      code: req.body.code
    }, { consume: false });
    const result = await queueJoinPaymentService.handleVerifiedJoin({
      tenant,
      otpId: req.body.otpId,
      payload
    }, { admitOtp: client => queueJoinOtpService.verifyJoinOtp({ tenant, otpId: req.body.otpId, code: req.body.code }, { client }) });

    if (result.requiresPayment) {
      res.status(201).json(projectPublicResult(result));
      return;
    }

    res.status(201).json(projectPublicResult(result));
  })
);

router.post(
  [
    "/tenant/:tenantSlug/join-payments/:paymentId/sync",
    "/tenant/:tenantSlug/location/:locationSlug/join-payments/:paymentId/sync"
  ],
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const result = await queueJoinPaymentService.syncQueueJoinPayment({
      tenant,
      paymentId: req.params.paymentId
    });

    res.json(projectPublicResult(result));
  })
);

router.get(
  "/payment-returns/:paymentId",
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.paymentId);
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      const error = new Error("Payment return not found.");
      error.statusCode = 404;
      throw error;
    }

    const payment = await queueJoinPaymentRepository.findPaymentById(paymentId);
    const tenant = payment
      ? await tenantRepository.findTenantById(payment.tenantId)
      : null;
    if (!payment || !tenant || !tenant.isActive) {
      const error = new Error("Payment return not found.");
      error.statusCode = 404;
      throw error;
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({
      tenantSlug: tenant.slug,
      locationSlug: payment.payload?.locationSlug || null
    });
  })
);

router.post(
  [
    "/tenant/:tenantSlug/join-otp/:otpId/resend",
    "/tenant/:tenantSlug/location/:locationSlug/join-otp/:otpId/resend"
  ],
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const otp = await queueJoinOtpService.resendJoinOtp({
      tenant,
      otpId: req.params.otpId
    });

    res.status(201).json(otp);
  })
);

router.post(
  "/tenant/:tenantSlug/tickets",
  maybeAuthenticate,
  asyncHandler(async (req, _res) => {
    await getTenantOrThrow(req.params.tenantSlug);
    const error = new Error("OTP verification is required before joining the queue.");
    error.statusCode = 400;
    throw error;
  })
);

router.delete(
  [
    "/tenant/:tenantSlug/tickets/:lookupCode",
    "/tenant/:tenantSlug/location/:locationSlug/tickets/:lookupCode"
  ],
  maybeAuthenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const requestedLocation = req.params.locationSlug
      ? await getLocationOrPrimary(tenant, req.params.locationSlug)
      : null;
    const existingTicket = await ticketRepository.findTicketByTenantAndLookupCode(
      tenant._id,
      String(req.params.lookupCode).toUpperCase()
    );

    if (!existingTicket) {
      const error = new Error("Waiting ticket not found.");
      error.statusCode = 404;
      throw error;
    }

    const authenticatedOwner = customerTicketAccess.userOwnsTicket(req.user, existingTicket);
    const requestOwner = customerTicketAccess.requestMatchesTicket(req.body, existingTicket);

    if (!authenticatedOwner && !requestOwner) {
      const error = new Error("We could not verify that this ticket belongs to you.");
      error.statusCode = 403;
      throw error;
    }

    if (
      requestedLocation &&
      String(existingTicket.locationId || "") !== String(requestedLocation._id)
    ) {
      const error = new Error("Waiting ticket not found.");
      error.statusCode = 404;
      throw error;
    }

    const ticketLocation = existingTicket.locationId
      ? await storeLocationRepository.findLocationById(existingTicket.locationId)
      : requestedLocation;

    if (!["waiting", "pending_carry_over"].includes(existingTicket.status)) {
      const error = new Error("Only waiting or carried-over tickets can be cancelled.");
      error.statusCode = 409;
      throw error;
    }

    const result = await cancelTicket(tenant, req.params.lookupCode, {
      actorUserId: req.user?._id,
      actorRole: req.user ? "customer" : null,
      source: "public",
      customerContact: { customerEmail: req.body?.customerEmail, customerPhone: req.body?.customerPhone },
      location: ticketLocation || undefined
    });

    if (!result) {
      const error = new Error("Waiting ticket not found.");
      error.statusCode = 404;
      throw error;
    }

    res.json({
      ticket: {
        lookupCode: result.ticket.lookupCode,
        status: result.ticket.status
      },
      snapshot: withoutStaffServiceTiming(result.snapshot)
    });
  })
);

router.get(
  ["/tenant/:tenantSlug/stream", "/tenant/:tenantSlug/location/:locationSlug/stream"],
  queueTicketReadLimiter,
  maybeAuthenticate,
  asyncHandler(async (req, res) => {
    const tenant = await getTenantOrThrow(req.params.tenantSlug);
    const location = await getLocationOrPrimary(tenant, req.params.locationSlug);
    const lookupCode = req.query.lookupCode
      ? String(req.query.lookupCode).trim().toUpperCase()
      : "";
    const authenticatedAtOpen = Boolean(req.user);
    const readAuthorizedTicket = () => readTrackingTicket(req, tenant._id, lookupCode, {
      locationId: location._id,
      revalidate: authenticatedAtOpen
    });
    if (lookupCode) await readAuthorizedTicket();

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    let closed = false;
    let sending = false;
    let pending = false;
    let unsubscribe = () => {};
    let heartbeat;
    let recovery;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(recovery);
      unsubscribe();
      res.end();
    };
    const writeSnapshot = async () => {
      if (closed) return;
      if (sending) { pending = true; return; }
      sending = true;
      try {
        let payload;
        if (lookupCode) {
          const { currentTenant, currentLocation } = await readCurrentQueueScope(tenant, location);
          payload = await buildTrackingReadSnapshot(
            req,
            await getQueueSnapshot(currentTenant, { lookupCode, location: currentLocation }),
            await readAuthorizedTicket(),
            currentTenant,
            lookupCode,
            { locationId: currentLocation._id, revalidate: authenticatedAtOpen, requireTicketLocation: true }
          );
        } else {
          const snapshot = await getQueueSnapshot(tenant, { location });
          const { currentLocation } = await readCurrentQueueScope(tenant, location);
          payload = discoverySnapshot(snapshot, currentLocation);
        }
        if (!closed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch (error) {
        if ([401, 403, 404].includes(error.statusCode)) cleanup();
        else console.error(error);
      } finally {
        sending = false;
        if (pending && !closed) {
          pending = false;
          void writeSnapshot().catch(console.error);
        }
      }
    };

    res.on("close", cleanup);
    await writeSnapshot();
    if (closed) return;

    unsubscribe = queueEvents.subscribe(
      tenant.slug,
      () => { void writeSnapshot(); },
      { locationId: location._id }
    );

    heartbeat = setInterval(() => {
      if (!closed) res.write(`event: heartbeat\ndata: ${Date.now()}\n\n`);
    }, 25000);
    // LISTEN/NOTIFY reconnects automatically; this bounded read also covers
    // a notification lost while the database connection was unavailable.
    recovery = setInterval(() => { void writeSnapshot(); }, 15000);
  })
);

module.exports = router;

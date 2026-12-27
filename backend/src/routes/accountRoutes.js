const express = require("express");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const asyncHandler = require("../middleware/asyncHandler");
const { authenticate, revalidateAuthenticatedUser } = require("../middleware/auth");
const { moderatePublicText } = require("../middleware/moderatePublicText");
const bookingRepository = require("../repositories/bookings");

const ticketRepository = require("../repositories/tickets");
const ticketBarcodeService = require("../services/ticketBarcodeService");
const tenantRepository = require("../repositories/tenants");
const userRepository = require("../repositories/users");
const bookingService = require("../services/bookingService");
const bookingSelectionServiceV4 = require("../services/bookingSelectionServiceV4");
const customerBookingDetailEvents = require("../services/customerBookingDetailEvents");
const { pool: dbPool } = require("../config/db");

const ratingService = require("../services/ratingService");
const passwordResetService = require("../services/passwordResetService");
const emailChangeService = require("../services/emailChangeService");
const phoneChangeService = require("../services/phoneChangeService");
const authService = require("../services/authService");
const mfaFlowService = require("../services/mfaFlowService");
const { userRequiresPrivilegedMfa } = require("../services/mfaService");
const pushNotificationService = require("../services/pushNotificationService");
const userAvatarUploadService = require("../services/userAvatarUploadService");
const { getImageUploadPolicy } = require("../services/imageUploadPolicy");
const customerTicketAccess = require("../services/customerTicketAccess");
const { assertPublicTextFieldsAllowed } = require("../services/contentModeration");
const { assertTenantPermission } = require("../middleware/auth");
const { formatPaginationMetadata, parsePaginationParams } = require("../utils/pagination");

const router = express.Router();

const avatarUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.user?._id || "anonymous"}:${ipKeyGenerator(req.ip)}`,
  message: { message: "Too many avatar upload attempts. Please try again later." }
});

router.use(authenticate);
router.get("/image-upload-policy", asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await getImageUploadPolicy());
}));
const notificationInbox = require("../services/customerNotificationInbox");
router.get("/notifications", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await notificationInbox.list(req.user._id, req.query.cursor, { limit: req.query.limit, unread: req.query.unread }));
}));
router.post("/notifications/:id/read", asyncHandler(async (req, res) => {
  res.json(await notificationInbox.markRead(req.user._id, req.params.id));
}));
for (const [path, method] of [["read-all", "markAllRead"], ["clear", "clear"]]) {
  router.post(`/notifications/${path}`, asyncHandler(async (req, res) => {
    if (!req.body || Object.keys(req.body).some(key => key !== "before")) {
      throw Object.assign(new Error("Provide the notification snapshot cutoff."), { statusCode: 400 });
    }
    res.json(await notificationInbox[method](req.user._id, req.body.before));
  }));
}

const deletionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `${req.user._id}:${ipKeyGenerator(req.ip)}`,
  message: { code: "DELETION_RATE_LIMIT", message: "Too many attempts. Try again later." }
});
function requireDeletionEnabled(req, _res, next) {
  if (process.env.ACCOUNT_DELETION_ENABLED !== "true" && !req.user.deletionRequestedAt) {
    return next(Object.assign(new Error("Account deletion is not available yet. Please try again later."), {
      statusCode: 503, code: "ACCOUNT_DELETION_UNAVAILABLE"
    }));
  }
  next();
}
router.get("/deletion-options", requireDeletionEnabled, asyncHandler(async (req, res) => {
  res.json({ passwordRequired: Boolean(req.user.passwordHash) });
}));
router.post("/delete", requireDeletionEnabled, deletionLimiter, asyncHandler(async (req, res) => {
  const result = await require("../services/accountDeletionService").requestDeletion({
    userId: req.user._id, password: req.body?.password, session: req.auth.session
  });
  require("../services/browserSessionService").clearBrowserSession(res, { secure: require("../config/env").authCookieSecure });
  res.status(202).json(result);
}));

router.use(moderatePublicText);

const barcodeLimiter = rateLimit({
  windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { message: "Too many QR code requests. Please try again later." }
});
router.post("/queue/tickets/:ticketId/barcode", barcodeLimiter, asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const hostname = String(req.hostname || "").toLowerCase();
  if (["sandbox.getprio.online", "sandbox-api.getprio.online"].includes(hostname)) {
    throw Object.assign(new Error("Ticket not found."), { statusCode: 404, code: "TICKET_NOT_FOUND" });
  }
  res.json(await ticketBarcodeService.issueForOwner(String(req.params.ticketId), String(req.user._id)));
}));

const favorites = require("../repositories/favorites");
router.get("/favorites", asyncHandler(async (req, res) => res.json({ vendors: await favorites.list(req.user._id) })));
router.put("/favorites/:tenantSlug", asyncHandler(async (req, res) => {
  if (!await favorites.add(req.user._id, req.params.tenantSlug)) return res.status(404).json({ message: "Vendor not found." });
  res.json({ favorite: true });
}));
router.delete("/favorites/:tenantSlug", asyncHandler(async (req, res) => {
  await favorites.remove(req.user._id, req.params.tenantSlug);
  res.json({ favorite: false });
}));

const emailChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.user?._id || "anonymous"}:${ipKeyGenerator(req.ip)}`,
  message: { message: "Too many email change verification attempts. Please try again later." }
});

function normalizeRequestText(value, fallback = "") {
  if (Array.isArray(value)) {
    return normalizeRequestText(value[0], fallback);
  }

  if (typeof value === "string") {
    const text = value.trim();
    return text || fallback;
  }

  return fallback;
}

function requireRequestParam(value, label) {
  if (typeof value !== "string") {
    const error = new Error(`${label} is required.`);
    error.statusCode = 400;
    throw error;
  }

  const text = value.trim();
  if (!text) {
    const error = new Error(`${label} is required.`);
    error.statusCode = 400;
    throw error;
  }

  return text;
}

function normalizeQueryText(value, fallback = "") {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  if (typeof value !== "string") {
    const error = new Error("Query parameter must be a single value.");
    error.statusCode = 400;
    throw error;
  }

  return normalizeRequestText(value, fallback);
}

const { customerQueueLifecycle } = require('../services/customerQueueLifecycle');

function formatCustomerTicket(ticket) {
  return {
    id: ticket._id,
    lookupCode: ticket.lookupCode,
    ticketNumber: ticket.ticketNumber,
    tenantName: ticket.tenantName,
    tenantSlug: ticket.tenantSlug,
    locationName: ticket.locationName,
    locationSlug: ticket.locationSlug,
    status: ticket.status,
    queueLifecycle: customerQueueLifecycle(ticket),
    statusReason: ticket.statusReason,
    customerConfirmedAt: ticket.customerConfirmedAt || null,
    serviceStartedAt: ticket.serviceStartedAt || null,
    serviceEndedAt: ticket.serviceEndedAt || null,
    serviceOutcome: ticket.serviceOutcome || null,
    carryOverExpiresAt: ticket.carryOverExpiresAt,
    currentQueueDayId: ticket.currentQueueDayId,
    journeySegments: ticket.journeySegments || [],
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt
  };
}

function formatManualPaymentDestination(booking) {
  if (booking.bookingPaymentSource === "group_funded" || booking.groupFundedBookingId) {
    return null;
  }

  // Manual Vendor bookings enter pending payment before a receipt exists.
  const awaitingPayment = booking.paymentStatus === "unpaid"
    || (booking.status === "pending" && booking.paymentStatus === "pending");
  const pendingWindowExpired = booking.status === "pending" && booking.pendingExpiresAt
    && new Date(booking.pendingExpiresAt).getTime() <= Date.now();
  if (
    !awaitingPayment ||
    booking.paymentProofObjectKey ||
    booking.paymentVerifiedAt ||
    booking.paymentRejectedAt ||
    booking.expiredAt ||
    pendingWindowExpired ||
    booking.checkedInAt ||
    booking.queueTicketId ||
    !["pending", "confirmed", "rescheduled"].includes(booking.status)
  ) {
    return null;
  }

  const hasPersistedBundle = Array.isArray(booking.bundleItems) && booking.bundleItems.length > 0;
  const bundleItems = hasPersistedBundle
    ? booking.bundleItems
    : [{
        priceAmountCents: Number(booking.servicePriceAmountCents || 0) * Number(booking.bookingQuantity || 1),
        manualPaymentRequired: booking.serviceManualPaymentRequired
      }];
  if (!booking.serviceManualPaymentRequired && !bundleItems.some((item) => item.manualPaymentRequired)) {
    return null;
  }

  const isBankTransfer = booking.locationPaymentMethodLabel === "Bank Transfer";
  if (!booking.locationPaymentQrActive || (!isBankTransfer && !booking.locationPaymentQrImageUrl)) {
    return null;
  }

  const hasKnownAmount = bundleItems.length > 0 && bundleItems.every((item) => {
    const amount = Number(item.priceAmountCents);
    return item.priceAmountCents !== null && item.priceAmountCents !== undefined && item.priceAmountCents !== ""
      && Number.isSafeInteger(amount) && amount >= 0;
  });
  const amountCents = booking.selectionContractVersion === 4
    ? (hasPersistedBundle && hasKnownAmount ? bundleItems.reduce((total, item) => total + Number(item.priceAmountCents), 0) : null)
    : bundleItems.reduce((total, item) => total + Number(item.priceAmountCents || 0), 0);

  return {
    methodLabel: booking.locationPaymentMethodLabel,
    ...(isBankTransfer ? { bankName: booking.locationPaymentBankName || "" } : {}),
    accountDisplayName: booking.locationPaymentAccountDisplayName,
    accountIdentifierDisplay: booking.locationPaymentAccountIdentifierDisplay,
    qrImageUrl: isBankTransfer ? "" : booking.locationPaymentQrImageUrl,
    amountCents,
    amountPendingConfirmation: booking.selectionContractVersion === 4 && amountCents === null,
    currency: booking.serviceCurrency || "PHP",
    unitPriceDisplay: booking.servicePriceDisplay
  };
}

function formatCustomerBooking(booking) {
  const groupFundedCampaign = booking.groupFundedCampaign
    ? {
        ...booking.groupFundedCampaign,
        bundleItems: Array.isArray(booking.groupFundedBundleItems)
          ? booking.groupFundedBundleItems.map((item) => ({
              id: item._id,
              serviceId: item.serviceId,
              serviceName: item.serviceNameSnapshot,
              serviceSlug: item.serviceSlugSnapshot,
              bookingQuantity: item.bookingQuantity,
              priceAmountCents: item.priceAmountCents,
              currency: item.currency,
              executionMode: item.executionMode,
              scheduledStartAt: item.scheduledStartAt,
              scheduledEndAt: item.scheduledEndAt,
              sortOrder: item.sortOrder
            }))
          : [],
        contributions: Array.isArray(booking.groupFundedContributions)
          ? booking.groupFundedContributions.map((contribution) => ({
              id: contribution._id,
              contributorDisplayName: contribution.participantDisplayName || "Contributor",
              amountCents: contribution.amountCents,
              currency: contribution.currency,
              contributionStatus: contribution.contributionStatus,
              submittedAt: contribution.submittedAt,
              verifiedAt: contribution.verifiedAt,
              rejectedAt: contribution.rejectedAt,
              rejectionReason: contribution.rejectionReason,
              refundStatus: contribution.refundStatus
            }))
          : []
      }
    : null;

  return {
    selectionContractVersion: booking.selectionContractVersion,
    resourceSelection: booking.resourceSelection||null,
    id: booking._id,
    reference: booking.reference,
    tenantId: booking.tenantId,
    tenantName: booking.tenantName,
    tenantSlug: booking.tenantSlug,
    locationId: booking.locationId,
    locationName: booking.locationName,
    locationSlug: booking.locationSlug,
    serviceId: booking.serviceId,
    serviceName: booking.serviceName,
    serviceSlug: booking.serviceSlug,
    serviceManualPaymentRequired: booking.serviceManualPaymentRequired,
    servicePriceAmountCents: booking.servicePriceAmountCents,
    serviceCurrency: booking.serviceCurrency,
    servicePriceDisplay: booking.servicePriceDisplay,
    bundleItems: booking.bundleItems || [],
    executionMode: booking.executionMode || "parallel",
    bookingQuantity: booking.bookingQuantity,
    scheduledStartAt: booking.scheduledStartAt,
    scheduledEndAt: booking.scheduledEndAt,
    status: booking.status,
    notes: booking.notes,
    paymentReference: booking.paymentReference,
    paymentStatus: booking.paymentStatus,
    groupFundedBookingId: booking.groupFundedBookingId,
    bookingPaymentSource: booking.bookingPaymentSource,

    groupFundedCampaign,
    manualPaymentDestination: formatManualPaymentDestination(booking),
    paymentProof: booking.paymentProofObjectKey
      ? {
          fileName: booking.paymentProofFileName,
          contentType: booking.paymentProofContentType,
          sizeBytes: booking.paymentProofSizeBytes,
          uploadedAt: booking.paymentProofUploadedAt
        }
      : null,
    paymentVerifiedAt: booking.paymentVerifiedAt,
    paymentRejectedAt: booking.paymentRejectedAt,
    paymentRejectionReason: booking.paymentRejectionReason,
    pendingExpiresAt: booking.pendingExpiresAt,
    expiredAt: booking.expiredAt,
    expirationReason: booking.expirationReason,
    fulfillmentOutcomeReason: booking.fulfillmentOutcomeReason,
    refundEligible: booking.refundEligible,
    fulfillmentResolvedAt: booking.fulfillmentResolvedAt,
    notifyByEmail: booking.notifyByEmail,
    notifyBySms: booking.notifyBySms,
    smsAlertFeePaymentId: booking.smsAlertFeePaymentId,
    contactVerifiedAt: booking.contactVerifiedAt,
    contactVerificationChannel: booking.contactVerificationChannel,
    linkedTicket: booking.queueTicketId
      ? {
          id: booking.queueTicketId,
          ticketNumber: booking.queueTicketNumber,
          lookupCode: booking.queueTicketLookupCode,
          status: booking.queueTicketStatus
        }
      : null,
    checkedInAt: booking.checkedInAt,
    customerSelfCheckInEnabled: booking.customerSelfCheckInEnabled === true,
    noShowAt: booking.noShowAt,
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt
  };
}

function formatAccountUser(user) {
  return {
    id: user._id,
    name: user.name,
    displayName: user.displayName || "",
    avatarUrl: user.avatarUrl || "",
    username: user.username,
    email: user.email,
    phone: user.phone,
    emailVerified: Boolean(user.emailVerified),
    mfaEnabled: Boolean(user.mfaEnabled),
    emailMfaEnabled: Boolean(user.emailMfaEnabled),
    hasPassword: Boolean(user.passwordHash),
    // Role membership is authoritative for privileged MFA. The persisted flag can
    // lag a role change, so use the same policy as the MFA enforcement boundary.
    mfaRequired: Boolean(user.mfaRequired || userRequiresPrivilegedMfa(user))
  };
}

function normalizeCustomerNotificationSettings(settings = {}) {
  return {
    bookingAlerts: settings.bookingAlerts !== false,
    queueAlerts: settings.queueAlerts !== false,

    preferredContactMethod: ["in_app", "email", "sms"].includes(settings.preferredContactMethod)
      ? settings.preferredContactMethod
      : "in_app"
  };
}

router.get(
  "/overview",
  asyncHandler(async (req, res) => {
    const [tickets, ticketStats, mfaMethods] = await Promise.all([
      ticketRepository.listTicketsForCustomerAccount(req.user, { limit: 50 }),
      ticketRepository.getCustomerTicketStats(req.user._id),
      mfaFlowService.getLoginMethods(req.user)
    ]);

    res.json({
    user: {
      ...formatAccountUser(req.user),
      totpMfaEnabled: mfaMethods.includes("totp"),
      emailMfaEnabled: mfaMethods.includes("email")
    },
    ticketStats,
    notificationSettings: normalizeCustomerNotificationSettings(req.user.notificationSettings),
    tickets: tickets.map(formatCustomerTicket)
  });
})
);

router.get(
  "/notification-settings",
  asyncHandler(async (req, res) => {
    res.json({
      notificationSettings: normalizeCustomerNotificationSettings(req.user.notificationSettings)
    });
  })
);

router.patch(
  "/notification-settings",
  asyncHandler(async (req, res) => {
    const notificationSettings = normalizeCustomerNotificationSettings(req.body || {});
    const updatedUser = await userRepository.updateUser(req.user._id, {
      notificationSettings
    });

    res.json({
      notificationSettings: normalizeCustomerNotificationSettings(updatedUser.notificationSettings)
    });
  })
);

router.post("/bookings/:bookingId/rating", asyncHandler(async (req, res) => res.status(201).json({ rating: await ratingService.rateVendor({ user: req.user, bookingId: req.params.bookingId, body: req.body || {} }) })));
router.get("/tickets/:lookupCode/rating", asyncHandler(async (req, res) => res.json(await ratingService.getQueueTicketRating({ user: req.user, lookupCode: req.params.lookupCode }))));
router.post("/tickets/:lookupCode/rating", asyncHandler(async (req, res) => res.status(201).json({ rating: await ratingService.rateQueueTicket({ user: req.user, lookupCode: req.params.lookupCode, body: req.body || {} }) })));

router.post("/ratings/dispute", asyncHandler(async (req, res) => res.status(201).json({ dispute: await ratingService.disputeRating({ user: req.user, body: req.body || {} }) })));
router.patch("/ratings/vendor-reviews/:reviewId", asyncHandler(async (req, res) => res.json({ rating: await ratingService.reviseVendorReview({ user: req.user, reviewId: req.params.reviewId, body: req.body || {} }) })));

router.post(
  "/push-subscriptions",
  asyncHandler(async (req, res) => {
    let tenant = null;
    const tenantSlug = String(req.body?.tenantSlug || "").trim();

    if (tenantSlug) {
      tenant = await tenantRepository.findTenantBySlug(tenantSlug, { activeOnly: true });
      if (!tenant) {
        const error = new Error("Tenant not found.");
        error.statusCode = 404;
        throw error;
      }

      assertTenantPermission(req.user, tenant._id, "tenant.queue.read");
    }

    const subscription = await pushNotificationService.saveSubscription({
      user: req.user,
      tenant,
      payload: req.body?.subscription || req.body,
      userAgent: req.headers["user-agent"] || ""
    });

    res.status(201).json({ subscription });
  })
);

router.delete(
  "/push-subscriptions/:subscriptionId",
  asyncHandler(async (req, res) => {
    const subscription = await pushNotificationService.deleteSubscription({
      user: req.user,
      subscriptionId: req.params.subscriptionId
    });

    if (!subscription) {
      const error = new Error("Push subscription not found.");
      error.statusCode = 404;
      throw error;
    }

    res.json({ subscription });
  })
);

router.patch(
  "/profile",
  asyncHandler(async (req, res) => {
    const name = String(req.body.name || "").trim();
    const displayName = normalizeRequestText(req.body.displayName).slice(0, 60);

    if (!name) {
      const error = new Error("Name is required.");
      error.statusCode = 400;
      throw error;
    }
    assertPublicTextFieldsAllowed({ Name: name, "Display name": displayName });

    const updatedUser = await userRepository.updateUser(req.user._id, {
      name,
      displayName: displayName || null
    });

    res.json({
      user: formatAccountUser(updatedUser),
      success: true,
      message: "Profile details updated."
    });
  })
);

router.post(
  "/email-change/start",
  emailChangeLimiter,
  asyncHandler(async (req, res) => {
    const result = await emailChangeService.start({
      user: req.user,
      newEmail: req.body?.newEmail,
      method: req.body?.method === "mfa" ? "mfa" : "current_email",
      password: req.body?.password,
      totpCode: req.body?.totpCode
    });
    res.json(result);
  })
);

router.post(
  "/email-change/verify-current",
  emailChangeLimiter,
  asyncHandler(async (req, res) => {
    res.json(await emailChangeService.verifyCurrent({
      user: req.user,
      challengeId: req.body?.challengeId,
      code: req.body?.code
    }));
  })
);

router.post(
  "/email-change/verify-new",
  emailChangeLimiter,
  asyncHandler(async (req, res) => {
    const updatedUser = await emailChangeService.verifyNew({
      user: req.user,
      challengeId: req.body?.challengeId,
      code: req.body?.code,
      sessionId: req.auth.sessionId,
      ipAddress: authService.getRequestIp(req),
      userAgent: authService.getUserAgent(req)
    });
    res.json({ user: formatAccountUser(updatedUser), success: true, message: "Your email address has been changed." });
  })
);

router.post(
  "/phone-change/start",
  emailChangeLimiter,
  asyncHandler(async (req, res) => {
    const result = await phoneChangeService.start({
      user: req.user,
      newPhone: req.body?.newPhone,
      method: req.body?.method === "totp" ? "totp" : "email",
      totpCode: req.body?.totpCode
    });
    res.json({ ...result, user: result.user ? formatAccountUser(result.user) : undefined });
  })
);

router.post(
  "/phone-change/verify-email",
  emailChangeLimiter,
  asyncHandler(async (req, res) => {
    const result = await phoneChangeService.verifyEmail({
      user: req.user,
      challengeId: req.body?.challengeId,
      code: req.body?.code,
      password: req.body?.password
    });
    res.json({ ...result, user: formatAccountUser(result.user) });
  })
);

router.post(
  "/profile/avatar",
  avatarUploadLimiter,
  express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "8mb" }),
  asyncHandler(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      const error = new Error("Avatar image payload is required.");
      error.statusCode = 400;
      throw error;
    }

    const result = await userAvatarUploadService.uploadAvatar({
      user: req.user,
      fileName: normalizeQueryText(req.query.fileName, "avatar"),
      contentType: normalizeQueryText(req.headers["content-type"]),
      fileBuffer: req.body
    });

    res.status(201).json({
      user: formatAccountUser(result.user),
      avatarUrl: result.avatarUrl,
      success: true,
      message: "Profile photo updated."
    });
  })
);

router.post(
  "/tickets/:lookupCode/claim",
  asyncHandler(async (req, res) => {
    const lookupCode = requireRequestParam(req.params.lookupCode, "Ticket lookup code").toUpperCase();

    if (!lookupCode) {
      const error = new Error("Ticket lookup code is required.");
      error.statusCode = 400;
      throw error;
    }

    const ticket = await ticketRepository.findTicketByLookupCode(lookupCode);
    if (!ticket) {
      const error = new Error("Ticket not found.");
      error.statusCode = 404;
      throw error;
    }

    if (ticket.userId && String(ticket.userId) === String(req.user._id)) {
      res.json({
        success: true,
        ticket: formatCustomerTicket({
          ...ticket,
          tenantName: null,
          tenantSlug: null,
          locationName: null,
          locationSlug: null
        })
      });
      return;
    }

    if (ticket.userId) {
      const error = new Error("We could not verify that this ticket belongs to you.");
      error.statusCode = 403;
      throw error;
    }

    if (!customerTicketAccess.userOwnsTicket(req.user, ticket)) {
      const error = new Error("We could not verify that this ticket belongs to you.");
      error.statusCode = 403;
      throw error;
    }

    const claimedTicket = await ticketRepository.claimTicketForUser(ticket._id, req.user._id);
    if (!claimedTicket) {
      const error = new Error("This ticket has already been claimed by another account.");
      error.statusCode = 409;
      throw error;
    }

    res.json({
      success: true,
      ticket: formatCustomerTicket({
        ...claimedTicket,
        tenantName: null,
        tenantSlug: null,
        locationName: null,
        locationSlug: null
      })
    });
  })
);

router.get(
  "/history",
  asyncHandler(async (req, res) => {
    const { page, pageSize, offset } = parsePaginationParams(req.query);
    const result = await ticketRepository.listTicketsForCustomerAccount(req.user, { page, pageSize, offset });
    const tickets = Array.isArray(result) ? result : result.tickets;
    const totalItems = Array.isArray(result) ? result.length : result.totalItems;

    res.json({
      tickets: tickets.map(formatCustomerTicket),
      pagination: formatPaginationMetadata(totalItems, page, pageSize)
    });
  })
);

// Authenticated customer-safe resource catalog. Vendor administration commands are never exposed here.
router.get("/bookings/resource-catalog", asyncHandler(async(req,res)=>{
 const v4=require('../services/bookingSelectionServiceV4');
 if(!v4.enabled())return res.json({contractVersion:4,enabled:false,services:[]});
 const scope=await v4.resolvePublicScope(String(req.query.tenantSlug||''),String(req.query.locationSlug||''),{catalogOnly:true});
 res.json(await v4.catalog(require('../config/db').pool,scope));
}));
router.post("/bookings/resource-slots", asyncHandler(async(req,res)=>{
 const v4=require('../services/bookingSelectionServiceV4'),scope=await v4.resolvePublicScope(String(req.body.tenantSlug||''),String(req.body.locationSlug||''));
 res.json(await v4.slots(require('../config/db').pool,scope,req.body));
}));
router.post("/bookings/resource-quote", asyncHandler(async(req,res)=>{
 const v4=require('../services/bookingSelectionServiceV4'),scope=await v4.resolvePublicScope(String(req.body.tenantSlug||''),String(req.body.locationSlug||''));
 res.setHeader("Cache-Control","no-store");
 res.json(await v4.quote(require('../config/db').pool,scope,req.body));
}));

router.get(
  "/bookings",
  asyncHandler(async (req, res) => {
    const { page, pageSize, offset } = parsePaginationParams(req.query);
    const search = normalizeRequestText(req.query.search);
    const status = normalizeRequestText(req.query.status, "all");
    const scheduledDateFrom = normalizeRequestText(req.query.scheduledDateFrom);
    const scheduledDateTo = normalizeRequestText(req.query.scheduledDateTo);
    await bookingService.expirePendingBookingsForCustomer(req.user._id);
    const result = await bookingRepository.listBookingsForCustomer(req.user._id, {
      page,
      pageSize,
      offset,
      search,
      status,
      scheduledDateFrom,
      scheduledDateTo
    });
    const bookings = Array.isArray(result) ? result : result.bookings;
    const totalItems = Array.isArray(result) ? result.length : result.totalItems;

    res.json({
      bookings: bookings.map(formatCustomerBooking),
      pagination: formatPaginationMetadata(totalItems, page, pageSize)
    });
  })
);

router.get(
  "/bookings/:bookingId",
  asyncHandler(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    await bookingService.expirePendingBookingsForCustomer(req.user._id);
    const booking = await bookingRepository.findBookingById(req.params.bookingId);
    if (!booking || String(booking.customerUserId) !== String(req.user._id)) {
      const error = new Error("Booking not found.");
      error.statusCode = 404;
      throw error;
    }

    const ratingStatus = await ratingService.getBookingRating({ user: req.user, bookingId: booking._id });
    res.json({ booking: { ...formatCustomerBooking(booking),
      customerName: booking.customerName || "", customerEmail: booking.customerEmail || "", customerPhone: booking.customerPhone || "",
      resourceSelection: await bookingSelectionServiceV4.publicDetails(dbPool, booking), organizerCampaign: null }, ratingStatus });
  })
);

router.get(
  "/bookings/:bookingId/stream",
  asyncHandler(async (req, res) => {
    const bookingId = req.params.bookingId;
    const openedUserId = String(req.user._id);
    // Authorize before consuming a stream slot or sending SSE headers.
    const atOpen = await bookingRepository.findBookingById(bookingId);
    if (!atOpen || String(atOpen.customerUserId) !== openedUserId) {
      const error = new Error("Booking not found.");
      error.statusCode = 404;
      throw error;
    }
    const release = customerBookingDetailEvents.acquire(req.ip || req.socket?.remoteAddress, openedUserId);
    if (!release) {
      return res.status(429).set("Retry-After", "30").set("Cache-Control", "no-store")
        .json({ message: "Too many booking detail streams. Please try again later." });
    }

    let closed = false;
    let started = false;
    let sending = false;
    let pending = false;
    let lastPayload = null;
    let expiryTimer = null;
    let heartbeat = null;
    let unsubscribe = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(expiryTimer);
      clearInterval(heartbeat);
      unsubscribe();
      release();
      if (res.headersSent && !res.writableEnded) res.end();
    };
    const readAuthorizedDetail = async () => {
      await revalidateAuthenticatedUser(req);
      if (String(req.user._id) !== openedUserId) {
        const error = new Error("Booking not found."); error.statusCode = 404; throw error;
      }
      const booking = await customerBookingDetailEvents.coalesceRead(bookingId, async () => {
        let current = await bookingRepository.findBookingById(bookingId);
        const now = Date.now();
        const start = new Date(current?.scheduledStartAt).getTime();
        const reminderReady = current && ["confirmed", "rescheduled"].includes(current.status)
          && !current.checkedInAt && !current.queueTicketId && Number.isFinite(start)
          && ((!current.checkInWindowNotifiedAt && now >= start - 15 * 60_000 && now <= start + 15 * 60_000)
            || (!current.checkInClosingNotifiedAt && now >= start + 10 * 60_000 && now <= start + 15 * 60_000));
        const expiryReady = current?.status === "pending" && current.pendingExpiresAt
          && new Date(current.pendingExpiresAt).getTime() <= now
          && !current.paymentProofObjectKey && !current.checkedInAt && !current.queueTicketId;
        if (expiryReady || reminderReady) {
          await bookingService.expirePendingBookingsForCustomer(current.customerUserId);
          current = await bookingRepository.findBookingById(bookingId);
        }
        if (!current) return null;
        return { booking: current, resourceSelection: await bookingSelectionServiceV4.publicDetails(dbPool, current) };
      });
      if (!booking || String(booking.booking.customerUserId) !== openedUserId) {
        const error = new Error("Booking not found."); error.statusCode = 404; throw error;
      }
      await revalidateAuthenticatedUser(req);
      const owner = await dbPool.query("SELECT customer_user_id FROM bookings WHERE id=$1", [bookingId]);
      if (String(req.user._id) !== openedUserId
        || String(owner.rows[0]?.customer_user_id) !== openedUserId) {
        const error = new Error("Booking not found."); error.statusCode = 404; throw error;
      }
      const current = booking.booking;
      const start = new Date(current.scheduledStartAt).getTime();
      const reminderWakeTimes = ["confirmed", "rescheduled"].includes(current.status)
        && !current.checkedInAt && !current.queueTicketId && Number.isFinite(start)
        ? [!current.checkInWindowNotifiedAt && start - 15 * 60_000,
          !current.checkInClosingNotifiedAt && start + 10 * 60_000].filter(Number.isFinite)
        : [];
      const ratingStatus = await ratingService.getBookingRating({ user: req.user, bookingId });
      return { nextReminderAt: reminderWakeTimes.filter(time => time > Date.now()).sort((a, b) => a - b)[0] || null,
        booking: { ...formatCustomerBooking(current),
        customerName: current.customerName || "", customerEmail: current.customerEmail || "",
        customerPhone: current.customerPhone || "", resourceSelection: booking.resourceSelection,
        organizerCampaign: null }, ratingStatus };
    };
    const scheduleNextWake = (detail) => {
      clearTimeout(expiryTimer);
      const booking = detail.booking;
      const pendingExpiryAt = booking.status === "pending" && booking.pendingExpiresAt && !booking.paymentProof
        && !booking.checkedInAt && !booking.linkedTicket
        ? new Date(booking.pendingExpiresAt).getTime() : Number.NaN;
      const nextWakeAt = Math.min(...[pendingExpiryAt, detail.nextReminderAt].filter(Number.isFinite));
      if (!Number.isFinite(nextWakeAt)) return;
      const remaining = nextWakeAt - Date.now();
      const delay = remaining > 0 ? remaining + 25 : customerBookingDetailEvents.RECOVERY_MS;
      expiryTimer = setTimeout(() => { void writeSnapshot(); }, Math.min(Math.max(delay, 100), 2_147_483_647));
      expiryTimer.unref?.();
    };
    const writeSnapshot = async () => {
      if (closed) return;
      if (!started || sending) { pending = true; return; }
      sending = true;
      try {
        const detail = await readAuthorizedDetail();
        if (closed) return;
        const payload = JSON.stringify({ booking: detail.booking, ratingStatus: detail.ratingStatus });
        scheduleNextWake(detail);
        if (payload !== lastPayload) {
          lastPayload = payload;
          if (!res.write(`event: booking\ndata: ${payload}\n\n`)) cleanup();
        }
      } catch (error) {
        if ([401, 403, 404].includes(error.statusCode)) cleanup();
        else console.error("[customer-booking-detail-stream-read]", error);
      } finally {
        sending = false;
        if (pending && !closed) {
          pending = false;
          void writeSnapshot();
        }
      }
    };

    res.on("close", cleanup);
    unsubscribe = customerBookingDetailEvents.subscribe(bookingId, () => { void writeSnapshot(); });
    try {
      await readAuthorizedDetail();
      if (closed) return;
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();
      started = true;
      await writeSnapshot();
      if (closed) return;
      heartbeat = setInterval(() => {
        if (!closed && !res.write(": keepalive\n\n")) cleanup();
      }, 25_000);
      heartbeat.unref?.();
    } catch (error) {
      cleanup();
      throw error;
    }
  })
);

router.post(
  "/bookings/:bookingId/arrival",
  asyncHandler(async (req, res) => {
    const result = await bookingService.checkInCustomerBooking({ user: req.user, bookingId: req.params.bookingId });
    res.json({ booking: formatCustomerBooking(result.booking) });
  })
);

router.post(
  "/bookings",
  asyncHandler(async (req, res) => {
    const booking = await bookingService.createCustomerBooking({
      user: req.user,
      body: req.body || {}
    });

    res.status(201).json({
      booking: formatCustomerBooking(booking)
    });
  })
);

router.post(
  "/bookings/:bookingId/payment-proof/uploads/direct",
  express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "8mb" }),
  asyncHandler(async (req, res) => {
    if (!req.body || !Buffer.isBuffer(req.body) || !req.body.length) {
      const error = new Error("Payment proof image payload is required.");
      error.statusCode = 400;
      throw error;
    }

    const upload = await bookingService.uploadCustomerPaymentProofDirect({
      user: req.user,
      bookingId: requireRequestParam(req.params.bookingId, "Booking"),
      body: {
        fileName: normalizeQueryText(req.query.fileName),
        contentType: normalizeQueryText(req.headers["content-type"])
      },
      fileBuffer: req.body
    });

    res.status(201).json(upload);
  })
);

router.post(
  "/bookings/:bookingId/payment-proof/uploads",
  asyncHandler(async (req, res) => {
    const upload = await bookingService.createCustomerPaymentProofUpload({
      user: req.user,
      bookingId: req.params.bookingId,
      body: req.body || {}
    });

    res.status(201).json(upload);
  })
);

router.post(
  "/bookings/:bookingId/payment-proof",
  asyncHandler(async (req, res) => {
    const booking = await bookingService.submitCustomerPaymentProof({
      user: req.user,
      bookingId: req.params.bookingId,
      body: req.body || {}
    });

    res.json({
      booking: formatCustomerBooking(booking)
    });
  })
);

router.get(
  "/bookings/:bookingId/payment-proof",
  asyncHandler(async (req, res) => {
    const proofAccess = await bookingService.createCustomerPaymentProofAccess({
      user: req.user,
      bookingId: req.params.bookingId
    });

    res.json(proofAccess);
  })
);

router.delete(
  "/bookings/:bookingId",
  asyncHandler(async (req, res) => {
    const booking = await bookingService.cancelCustomerBooking({
      user: req.user,
      bookingId: req.params.bookingId,
      reason: req.body?.reason
    });

    res.json({
      booking: formatCustomerBooking(booking)
    });
  })
);

router.post(
  "/password",
  asyncHandler(async (req, res) => {
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");

    if (!currentPassword || !newPassword) {
      const error = new Error("currentPassword and newPassword are required.");
      error.statusCode = 400;
      throw error;
    }

    await passwordResetService.changePassword({
      user: req.user,
      currentPassword,
      newPassword,
      req
    });

    res.json({
      success: true,
      message: "Your password has been changed. Please sign in again."
    });
  })
);

module.exports = router;

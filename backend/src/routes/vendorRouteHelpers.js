const surfaceEnv = require("../config/env");
const storeLocationRepository = require("../repositories/storeLocations");
const vendorServiceRepository = require("../repositories/vendorServices");
const storeHoursService = require("../services/storeHoursService");
const { assertPublicTextFieldsAllowed } = require("../services/contentModeration");
const { isValidTimeZone } = require("../utils/timezones");
const {
  appBaseUrl: configuredAppBaseUrl,
  mobileQrBaseUrl: configuredMobileQrBaseUrl
} = require("../config/env");
const { buildJoinUrl, buildQueueQrUrl } = require("../publicLinks.ts");

const BOOKING_CAPACITY_SCOPES = new Set(["service", "location"]);

async function getAuthorizedTenant(user, tenantSlug, tenantRepository, userHasTenantAccess) {
  const tenant = await tenantRepository.findTenantBySlug(String(tenantSlug).toLowerCase());
  if (!tenant) {
    const error = new Error("Tenant not found.");
    error.statusCode = 404;
    throw error;
  }

  if (!userHasTenantAccess(user, tenant._id)) {
    const error = new Error("You do not have access to that tenant.");
    error.statusCode = 403;
    throw error;
  }

  return tenant;
}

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

async function getLocationForTenant(tenant, locationSlug, options = {}) {
  const normalizedLocationSlug = normalizeRequestText(locationSlug);

  if (normalizedLocationSlug) {
    const location = await storeLocationRepository.findLocationByTenantAndSlug(
      tenant._id,
      normalizedLocationSlug,
      options
    );
    if (!location) {
      const error = new Error("Location not found.");
      error.statusCode = 404;
      throw error;
    }
    return location;
  }

  return storeLocationRepository.findPrimaryLocationByTenantId(tenant._id, options);
}

function normalizeTenantNotificationSettings(settings = {}) {
  return {
    queueJoin: settings.queueJoin !== false,
    bookingIntake: settings.bookingIntake !== false,
    paymentProofReview: settings.paymentProofReview !== false,
    bookingStatusChanges: settings.bookingStatusChanges !== false
  };
}

function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function buildLocationLinks(location, tenant, options = {}) {
  const appBaseUrl = normalizeBaseUrl(options.appBaseUrl || surfaceEnv.customerAppUrl || configuredAppBaseUrl);
  const mobileQrBaseUrl = normalizeBaseUrl(
    options.mobileQrBaseUrl || configuredMobileQrBaseUrl || appBaseUrl
  );
  // Production queue QR codes should land on the Customer app even when a
  // legacy mobile origin is still configured; retain that origin as fallback
  // for local environments without a separate Customer app origin.
  const customerQrBaseUrl = normalizeBaseUrl(
    options.customerAppUrl || surfaceEnv.customerAppUrl || mobileQrBaseUrl
  );

  return {
    joinUrl: buildJoinUrl(appBaseUrl, tenant.slug, location.slug),
    qrJoinUrl: buildQueueQrUrl(
      customerQrBaseUrl,
      tenant.slug,
      location.slug,
      location.queueJoinId
    ),
    monitorUrl: location.queueBoardId ? `${String(options.vendorAppUrl || surfaceEnv.vendorAppUrl || appBaseUrl).replace(/\/+$/, "")}/queue-board/${location.queueBoardId}` : ""
  };
}

async function formatLocation(location, tenant) {
  const hours = await storeLocationRepository.listHoursByLocationId(location._id);
  const openStatus = await storeHoursService.getOpenStatus(location, { hours });
  const locationLinks = buildLocationLinks(location, tenant);

  return {
    id: String(location._id),
    queueJoinId: location.queueJoinId,
    tenantId: String(location.tenantId),
    name: location.name,
    slug: location.slug,
    imageUrl: location.imageUrl || "",
    addressLine1: location.addressLine1,
    addressLine2: location.addressLine2,
    city: location.city,
    province: location.province,
    postalCode: location.postalCode,
    country: location.country,
    contactEmail: location.contactEmail,
    contactPhone: location.contactPhone,
    timezone: location.timezone,
    paymentMethodLabel: location.paymentMethodLabel,
    paymentBankName: location.paymentBankName,
    paymentAccountDisplayName: location.paymentAccountDisplayName,
    paymentAccountIdentifierDisplay: location.paymentAccountIdentifierDisplay,
    paymentQrImageUrl: location.paymentQrImageUrl,
    paymentQrActive: location.paymentQrActive,
    queueLifecycleMode: location.queueLifecycleMode || "legacy",
    customerSelfCheckInEnabled: location.customerSelfCheckInEnabled === true,
    serviceTimingEnabled: location.serviceTimingEnabled === true,
    isPrimary: location.isPrimary,
    isActive: location.isActive,
    ...locationLinks,
    openStatus,
    hours: hours.map((hour) => ({
      weekday: hour.weekday,
      opensAt: hour.opensAt,
      closesAt: hour.closesAt,
      isClosed: hour.isClosed
    }))
  };
}

function normalizeLocationPayload(body, existingLocation = null) {
  const next = { ...body };
  for (const field of ["isActive", "isPrimary"]) {
    if (Object.hasOwn(next, field) && typeof next[field] !== "boolean") {
      throw Object.assign(new Error("Location active and primary settings must be true or false."), { statusCode: 400 });
    }
  }
  if (Object.prototype.hasOwnProperty.call(next, "customerSelfCheckInEnabled") && typeof next.customerSelfCheckInEnabled !== "boolean") {
    const error = new Error("Customer arrival setting must be true or false.");
    error.statusCode = 400;
    throw error;
  }
  if (Object.prototype.hasOwnProperty.call(next, "serviceTimingEnabled") && typeof next.serviceTimingEnabled !== "boolean") {
    const error = new Error("Service timing setting must be true or false.");
    error.statusCode = 400;
    throw error;
  }
  const textFields = [
    "name",
    "slug",
    "imageUrl",
    "addressLine1",
    "addressLine2",
    "city",
    "province",
    "postalCode",
    "country",
    "contactEmail",
    "contactPhone",
    "timezone",
    "paymentMethodLabel",
    "paymentBankName",
    "paymentAccountDisplayName",
    "paymentAccountIdentifierDisplay",
    "paymentQrImageUrl"
  ];

  for (const field of textFields) {
    if (Object.prototype.hasOwnProperty.call(next, field) && typeof next[field] === "string") {
      next[field] = next[field].trim();
    }
  }

  if (Object.prototype.hasOwnProperty.call(next, "timezone") && !isValidTimeZone(next.timezone)) {
    const error = new Error("A valid location timezone is required.");
    error.statusCode = 400;
    throw error;
  }

  assertPublicTextFieldsAllowed({
    "Location name": next.name,
    "Location slug": next.slug,
    "Location address line 1": next.addressLine1,
    "Location address line 2": next.addressLine2,
    "Location city": next.city,
    "Location province": next.province,
    "Location country": next.country,
    "Payment method": next.paymentMethodLabel,
    "Bank name": next.paymentBankName,
    "Account owner": next.paymentAccountDisplayName
  });

  if (Object.prototype.hasOwnProperty.call(next, "paymentQrActive")) {
    next.paymentQrActive = next.paymentQrActive === true;
  }

  const paymentQrActive = Object.prototype.hasOwnProperty.call(next, "paymentQrActive")
    ? next.paymentQrActive
    : existingLocation?.paymentQrActive ?? false;
  const paymentMethodLabel = Object.prototype.hasOwnProperty.call(next, "paymentMethodLabel")
    ? next.paymentMethodLabel
    : existingLocation?.paymentMethodLabel || "";
  const paymentAccountDisplayName = Object.prototype.hasOwnProperty.call(next, "paymentAccountDisplayName")
    ? next.paymentAccountDisplayName
    : existingLocation?.paymentAccountDisplayName || "";
  const paymentBankName = Object.prototype.hasOwnProperty.call(next, "paymentBankName")
    ? next.paymentBankName
    : existingLocation?.paymentBankName || "";
  const paymentQrImageUrl = Object.prototype.hasOwnProperty.call(next, "paymentQrImageUrl")
    ? next.paymentQrImageUrl
    : existingLocation?.paymentQrImageUrl || "";

  const isBankTransfer = paymentMethodLabel === "Bank Transfer";
  const paymentAccountIdentifierDisplay = Object.prototype.hasOwnProperty.call(next, "paymentAccountIdentifierDisplay")
    ? next.paymentAccountIdentifierDisplay
    : existingLocation?.paymentAccountIdentifierDisplay || "";
  if (paymentQrActive && (!paymentMethodLabel || !paymentAccountDisplayName || (!isBankTransfer && !paymentQrImageUrl) || (isBankTransfer && (!paymentBankName || !paymentAccountIdentifierDisplay)))) {
    const error = new Error("Active payment details require a method, account owner, and either a QR image or complete bank details for bank transfers.");
    error.statusCode = 400;
    throw error;
  }

  return next;
}

function normalizeCounterSlug(value) {
  return (String(value || "").toLowerCase().match(/[a-z0-9]+/g) || []).join("-");
}

function buildPriceDisplay(priceAmountCents, currency = "PHP") {
  const amount = Number(priceAmountCents || 0) / 100;
  return new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency,
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2
  }).format(amount);
}

function normalizeServicePayload(body, existingService = null) {
  const hasName = Object.prototype.hasOwnProperty.call(body, "name");
  const name = hasName ? String(body.name || "").trim() : existingService?.name;
  if (!name) {
    const error = new Error("name is required.");
    error.statusCode = 400;
    throw error;
  }

  const durationMinutes = Object.prototype.hasOwnProperty.call(body, "durationMinutes")
    ? Number(body.durationMinutes)
    : existingService?.durationMinutes;
  if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 480) {
    const error = new Error("durationMinutes must be between 5 and 480.");
    error.statusCode = 400;
    throw error;
  }

  const priceAmountCents = Object.prototype.hasOwnProperty.call(body, "priceAmountCents")
    ? Number(body.priceAmountCents)
    : existingService?.priceAmountCents ?? 0;
  if (!Number.isInteger(priceAmountCents) || priceAmountCents < 0) {
    const error = new Error("priceAmountCents must be a non-negative integer.");
    error.statusCode = 400;
    throw error;
  }

  const pricingBasis = Object.prototype.hasOwnProperty.call(body, "pricingBasis")
    ? body.pricingBasis
    : existingService?.pricingBasis || "flat_per_booking";
  if (!["flat_per_booking", "per_selected_resource_duration_unit"].includes(pricingBasis)) {
    const error = new Error("pricingBasis is invalid.");
    error.statusCode = 400;
    throw error;
  }

  const slugSource = Object.prototype.hasOwnProperty.call(body, "slug")
    ? body.slug
    : existingService?.slug || name;
  const slug = vendorServiceRepository.normalizeServiceSlug(slugSource);
  if (!slug) {
    const error = new Error("slug must contain at least one letter or number.");
    error.statusCode = 400;
    throw error;
  }

  const currency = "PHP";
  const priceDisplay = typeof body.priceDisplay === "string" && body.priceDisplay.trim()
    ? body.priceDisplay.trim()
    : buildPriceDisplay(priceAmountCents, currency);
  const allowBookingQuantity = Object.prototype.hasOwnProperty.call(body, "allowBookingQuantity")
    ? body.allowBookingQuantity === true
    : existingService?.allowBookingQuantity ?? false;
  const bookingQuantityLabel = typeof body.bookingQuantityLabel === "string" && body.bookingQuantityLabel.trim()
    ? body.bookingQuantityLabel.trim().slice(0, 40)
    : existingService?.bookingQuantityLabel || "Units";
  const unitLimit = (field, fallback) => {
    const value = Object.prototype.hasOwnProperty.call(body, field) ? body[field] : existingService?.[field] ?? fallback;
    if ((typeof value !== "number" && typeof value !== "string") || !String(value).trim() || !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 24) {
      throw Object.assign(new Error(`${field} must be a whole number between 1 and 24.`), { statusCode: 400 });
    }
    return Number(value);
  };
  const bookingQuantityMin = unitLimit("bookingQuantityMin", 1);
  const bookingQuantityMax = unitLimit("bookingQuantityMax", 24);
  if (bookingQuantityMin > bookingQuantityMax) {
    throw Object.assign(new Error("Minimum duration units must not exceed maximum duration units."), { statusCode: 400 });
  }
  if (allowBookingQuantity && durationMinutes * bookingQuantityMin > 1440) {
    throw Object.assign(new Error("Minimum quantity must fit within a 24-hour booking. Reduce the quantity or duration."), { statusCode: 400 });
  }
  const manualPaymentRequired = Object.prototype.hasOwnProperty.call(body, "manualPaymentRequired")
    ? body.manualPaymentRequired === true
    : existingService?.manualPaymentRequired ?? false;
  const bookingCapacityScope = Object.prototype.hasOwnProperty.call(body, "bookingCapacityScope")
    ? String(body.bookingCapacityScope || "").trim()
    : existingService?.bookingCapacityScope || "service";
  if (!BOOKING_CAPACITY_SCOPES.has(bookingCapacityScope)) {
    const error = new Error("bookingCapacityScope must be service or location.");
    error.statusCode = 400;
    throw error;
  }

  const description = typeof body.description === "string"
    ? body.description.trim()
    : existingService?.description || "";
  assertPublicTextFieldsAllowed({
    "Service name": name,
    "Service slug": slug,
    "Service description": description,
    "Booking quantity label": bookingQuantityLabel
  });

  return {
    name,
    slug,
    imageUrl: typeof body.imageUrl === "string"
      ? body.imageUrl.trim()
      : existingService?.imageUrl || "",
    description,
    durationMinutes,
    allowBookingQuantity,
    bookingQuantityLabel,
    bookingQuantityMin,
    bookingQuantityMax,
    manualPaymentRequired,
    bookingCapacityScope,
    priceAmountCents,
    pricingBasis,
    currency,
    priceDisplay,
    isActive: Object.prototype.hasOwnProperty.call(body, "isActive")
      ? body.isActive !== false
      : existingService?.isActive ?? true,
    sortOrder: Object.prototype.hasOwnProperty.call(body, "sortOrder")
      ? Number(body.sortOrder || 0)
      : existingService?.sortOrder || 0
  };
}

function normalizeOptionalInteger(value, fieldName) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const next = Number(value);
  if (!Number.isInteger(next)) {
    const error = new Error(`${fieldName} must be an integer.`);
    error.statusCode = 400;
    throw error;
  }

  return next;
}

function normalizeGroupFundedLocationServicePayload(entry = {}) {
  const settings = entry.groupFunded && typeof entry.groupFunded === "object"
    ? entry.groupFunded
    : {};
  const enabled = Object.prototype.hasOwnProperty.call(settings, "enabled")
    ? settings.enabled === true
    : entry.groupFundedEnabled === true;
  const allowPublicCampaigns = Object.prototype.hasOwnProperty.call(settings, "allowPublicCampaigns")
    ? settings.allowPublicCampaigns === true
    : entry.groupFundedAllowPublicCampaigns === true;

  const groupFunded = {
    enabled,
    minRequiredContributors: normalizeOptionalInteger(
      settings.minRequiredContributors ?? entry.groupFundedMinRequiredContributors,
      "groupFunded.minRequiredContributors"
    ),
    maxRequiredContributors: normalizeOptionalInteger(
      settings.maxRequiredContributors ?? entry.groupFundedMaxRequiredContributors,
      "groupFunded.maxRequiredContributors"
    ),
    defaultRequiredContributors: normalizeOptionalInteger(
      settings.defaultRequiredContributors ?? entry.groupFundedDefaultRequiredContributors,
      "groupFunded.defaultRequiredContributors"
    ),
    minContributionAmountCents: null,
    maxContributionAmountCents: null,
    minDeadlineHours: normalizeOptionalInteger(
      settings.minDeadlineHours ?? entry.groupFundedMinDeadlineHours,
      "groupFunded.minDeadlineHours"
    ),
    maxDeadlineDays: normalizeOptionalInteger(
      settings.maxDeadlineDays ?? entry.groupFundedMaxDeadlineDays,
      "groupFunded.maxDeadlineDays"
    ),
    allowPublicCampaigns
  };

  if (!groupFunded.enabled) {
    return {
      enabled: false,
      minRequiredContributors: groupFunded.minRequiredContributors,
      maxRequiredContributors: groupFunded.maxRequiredContributors,
      defaultRequiredContributors: groupFunded.defaultRequiredContributors,
      minContributionAmountCents: groupFunded.minContributionAmountCents,
      maxContributionAmountCents: groupFunded.maxContributionAmountCents,
      minDeadlineHours: groupFunded.minDeadlineHours,
      maxDeadlineDays: groupFunded.maxDeadlineDays,
      allowPublicCampaigns
    };
  }

  const requiredIntegerFields = [
    ["minRequiredContributors", 2, 100],
    ["maxRequiredContributors", 2, 100],
    ["minDeadlineHours", 1, 720],
    ["maxDeadlineDays", 1, 90]
  ];

  for (const [field, min, max] of requiredIntegerFields) {
    const value = groupFunded[field];
    if (!Number.isInteger(value) || value < min || value > max) {
      const error = new Error(`groupFunded.${field} must be between ${min} and ${max} when group-funded booking is enabled.`);
      error.statusCode = 400;
      throw error;
    }
  }

  if (groupFunded.minRequiredContributors > groupFunded.maxRequiredContributors) {
    const error = new Error("groupFunded contributor bounds must satisfy min <= max.");
    error.statusCode = 400;
    throw error;
  }

  groupFunded.defaultRequiredContributors = Math.min(
    groupFunded.maxRequiredContributors,
    Math.max(groupFunded.minRequiredContributors, 4)
  );

  if (groupFunded.minDeadlineHours > groupFunded.maxDeadlineDays * 24) {
    const error = new Error("groupFunded deadline bounds must satisfy min hours <= max days.");
    error.statusCode = 400;
    throw error;
  }

  return groupFunded;
}

function formatVendorService(service) {
  return {
    id: String(service._id),
    tenantId: String(service.tenantId),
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
    bookingCapacityScope: service.bookingCapacityScope || "service",
    priceAmountCents: service.priceAmountCents,
    pricingBasis: service.pricingBasis,
    currency: service.currency,
    priceDisplay: service.priceDisplay,
    isActive: service.isActive,
    sortOrder: service.sortOrder,
    createdAt: service.createdAt,
    updatedAt: service.updatedAt
  };
}

async function normalizeLocationServicesPayload(body, existingService, tenant, options = {}) {
  if (!Array.isArray(body.locationServices)) {
    return [];
  }

  const locations = await Promise.allSettled(
    body.locationServices.map(async (entry) => {
      const locationSlug = normalizeRequestText(entry?.locationSlug);
      if (!locationSlug) {
        return null;
      }
      const location = await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, locationSlug, options);
      if (!location) {
        const error = new Error(`Location not found for slug ${locationSlug}.`);
        error.statusCode = 404;
        throw error;
      }
      return {
        tenantId: tenant._id,
        locationId: location._id,
        serviceId: existingService?._id || null,
        capacity: Number(entry.capacity || 1),
        isActive: entry.isActive !== false,
        sortOrder: Number(entry.sortOrder || 0),
        priceAmountCents: entry.priceAmountCents === undefined ? null : entry.priceAmountCents,
        priceDisplay: entry.priceDisplay === undefined ? null : entry.priceDisplay,
        groupFunded: normalizeGroupFundedLocationServicePayload(entry)
      };
    })
  );

  const failed = locations.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  return locations.map(result => result.value).filter(Boolean);
}

module.exports = {
  buildLocationLinks,
  buildPriceDisplay,
  formatLocation,
  formatVendorService,
  getAuthorizedTenant,
  getLocationForTenant,
  normalizeCounterSlug,
  normalizeGroupFundedLocationServicePayload,
  normalizeLocationPayload,
  normalizeLocationServicesPayload,
  normalizeServicePayload,
  normalizeRequestText,
  normalizeTenantNotificationSettings
};

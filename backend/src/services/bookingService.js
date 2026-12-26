const queueTypes = require("./queueTypeService");
const maintenance = require('./platformMaintenanceService');
const ticketServicePlanService = require("./ticketServicePlanService");
const bookingRepository = require("../repositories/bookings");
const vendorBookingCustomers = require("../repositories/vendorBookingCustomers");
const db = require("../config/db");
const resourceLedger = require("../repositories/resourceLedger");
const bookingResourceReservationService = require("./bookingResourceReservationService");
const permissions = require("./permissions");
const tenantMembershipLocationRepository = require("../repositories/tenantMembershipLocations");
const tenantRepository = require("../repositories/tenants");
const storeLocationRepository = require("../repositories/storeLocations");
const vendorServiceRepository = require("../repositories/vendorServices");
const locationServiceRepository = require("../repositories/locationServices");
const vendorAvailabilityRepository = require("../repositories/vendorAvailability");
const bookingOtpService = require("./bookingOtpService");
const bookingSmsAlertPaymentService = require("./bookingSmsAlertPaymentService");
const notificationService = require("./notificationService");
const { bookingEmail } = require("./bookingEmailTemplates");
const vendorBookingEmail = require("./vendorBookingEmailService");
const paymentProofStorageService = require("./paymentProofStorageService");
const pushNotificationService = require("./pushNotificationService");

const { assertPublicTextFieldsAllowed } = require("./contentModeration");
const { normalizePhilippineMobileNumber } = require("../utils/phone");
const { isValidContactEmail } = require("../utils/email");
const entitlementAdmissionService = require("./entitlementAdmissionService");
const allowanceService = require("./allowanceService");

const { BOOKING_CHECK_IN_WINDOW_MINUTES: CHECK_IN_WINDOW_MINUTES } = require("./queueDispatchRules");
const PENDING_BOOKING_EXPIRATION_MINUTES = 15;
const PENDING_BOOKING_EXPIRATION_REASON = "Expired after pending booking window.";
let queueServiceForTest = null;

function getQueueService() {
  return queueServiceForTest || require("./queueService");
}

function setQueueServiceForTest(queueService) {
  queueServiceForTest = queueService;
}

async function publishBookingSnapshot(tenant, location) {
  try {
    await getQueueService().publishSnapshot(tenant, { location });
  } catch {
    // Booking writes should not fail if a live dashboard refresh cannot be published.
  }
}

function normalizeDateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date;
}

function normalizeBookingQuantity(value) {
  const quantity = Number(value || 1);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 24) {
    const error = new Error("bookingQuantity must be between 1 and 24.");
    error.statusCode = 400;
    throw error;
  }
  return quantity;
}

function getServiceDurationMinutes(service) {
  const serviceDurationMinutes = Number(service.durationMinutes);
  if (!Number.isFinite(serviceDurationMinutes) || serviceDurationMinutes <= 0) {
    const error = new Error("Service duration must be configured before bookings can be created.");
    error.statusCode = 409;
    throw error;
  }
  return serviceDurationMinutes;
}

function getBookingDurationMinutes(service, bookingQuantity) {
  return getServiceDurationMinutes(service) * bookingQuantity;
}

function getBookingCapacityServiceId(service, capacityScope = "service") {
  return service.bookingCapacityScope === "location" || capacityScope === "location" ? null : service._id;
}

function resolveEffectiveCapacity(serviceCapacity, availabilityCapacity) {
  return Math.max(Number(serviceCapacity || 1), Number(availabilityCapacity || 1));
}

async function getLocationServiceForBooking(tenantId, locationId, service, options = {}) {
  return locationServiceRepository.findLocationServiceByLocationAndServiceId(
    tenantId,
    locationId,
    service._id,
    options
  );
}

function normalizeServiceBookingQuantity(service, value) {
  const bookingQuantity = normalizeBookingQuantity(value);
  if (!service.allowBookingQuantity && bookingQuantity !== 1) {
    const error = new Error("This service does not allow booking multiple units.");
    error.statusCode = 400;
    throw error;
  }
  if (service.allowBookingQuantity) {
    const min = service.bookingQuantityMin ?? 1;
    const max = service.bookingQuantityMax ?? 24;
    if (bookingQuantity < min || bookingQuantity > max) {
      throw Object.assign(new Error(`This service requires between ${min} and ${max} duration units.`), { statusCode: 400 });
    }
  }
  return service.allowBookingQuantity ? bookingQuantity : 1;
}

function normalizeBookingBundleItems(body, primaryServiceSlug) {
  const rawItems = Array.isArray(body.bundleItems) && body.bundleItems.length
    ? body.bundleItems
    : [{ serviceSlug: primaryServiceSlug, bookingQuantity: body.bookingQuantity }];
  if (rawItems.length > 12) {
    const error = new Error("A booking bundle can contain at most 12 services.");
    error.statusCode = 400;
    throw error;
  }
  const seen = new Set();
  return rawItems.map((item, sortOrder) => {
    const serviceSlug = vendorServiceRepository.normalizeServiceSlug(item?.serviceSlug || primaryServiceSlug);
    if (!serviceSlug || seen.has(serviceSlug)) {
      const error = new Error("Booking bundle services must be unique.");
      error.statusCode = 400;
      throw error;
    }
    seen.add(serviceSlug);
    return { serviceSlug, bookingQuantity: item?.bookingQuantity, sortOrder };
  });
}

function buildLinkedQueueTicketSummary(ticket) {
  return {
    id: String(ticket._id),
    ticketNumber: ticket.ticketNumber,
    lookupCode: ticket.lookupCode,
    status: ticket.status
  };
}

function assertBookingBelongsToTenantLocation(booking, tenant, location) {
  if (!booking || String(booking.tenantId) !== String(tenant._id)) {
    const error = new Error("Booking not found.");
    error.statusCode = 404;
    throw error;
  }

  if (location && String(booking.locationId) !== String(location._id)) {
    const error = new Error("Booking not found for this location.");
    error.statusCode = 404;
    throw error;
  }
}

function getCheckInWindowState(booking, now = new Date()) {
  const scheduledStartAt = new Date(booking.scheduledStartAt);
  const earlyAt = new Date(scheduledStartAt.getTime() - CHECK_IN_WINDOW_MINUTES * 60 * 1000);
  const lateAt = new Date(scheduledStartAt.getTime() + CHECK_IN_WINDOW_MINUTES * 60 * 1000);
  const nowMs = now.getTime();

  return {
    earlyAt,
    lateAt,
    isTooEarly: nowMs < earlyAt.getTime(),
    isLate: nowMs > lateAt.getTime(),
    isWithinWindow: nowMs >= earlyAt.getTime() && nowMs <= lateAt.getTime()
  };
}

function getPendingBookingExpiration() {
  return new Date(Date.now() + PENDING_BOOKING_EXPIRATION_MINUTES * 60 * 1000).toISOString();
}

function hasActiveLocationPaymentQr(location) {
  return Boolean(
    location?.paymentQrActive &&
      location.paymentMethodLabel &&
      location.paymentAccountDisplayName &&
      (location.paymentMethodLabel === "Bank Transfer"
        ? location.paymentBankName && location.paymentAccountIdentifierDisplay
        : location.paymentQrImageUrl)
  );
}

function assertManualPaymentDestinationAvailable({ service, location }) {
  if (!service.manualPaymentRequired) {
    return;
  }

  if (!hasActiveLocationPaymentQr(location)) {
    const error = new Error("Manual payment is not available for this service at the selected branch.");
    error.statusCode = 409;
    throw error;
  }
}

async function expirePendingBookings(options = {}) {
  if (!bookingRepository.listPendingBookingExpiryScopes) return [];
  const criteria = { tenantId: options.tenantId, locationId: options.locationId,
    customerUserId: options.customerUserId, now: await bookingRepository.getPendingBookingExpiryCutoff(),
    reason: PENDING_BOOKING_EXPIRATION_REASON };
  const scopes = await bookingRepository.listPendingBookingExpiryScopes(criteria);
  const expiredIds = [];
  for (const scope of scopes) {
    const committed = await resourceLedger.withSystemExpiryTransaction({ pool: db.pool, ...scope }, async (client, ledger) => {
      const ids = await bookingRepository.expirePendingBookings({ ...criteria, ...scope, client });
      for (const bookingId of ids) {
        const booking = await bookingRepository.findBookingByIdForUpdate(bookingId, { client });
        if (!booking || String(booking.tenantId) !== scope.tenantId || String(booking.locationId) !== scope.locationId) {
          const error = new Error("Expired booking scope changed."); error.statusCode = 409; throw error;
        }
        await bookingResourceReservationService.cancelBookingReservations({ client, ledger, booking, operation: "expiry:cancel" });
      }
      if (ids.length) await client.query(`UPDATE resource_ledger_scopes SET revision=revision+1
        WHERE tenant_id=$1 AND location_id=$2`, [scope.tenantId, scope.locationId]);
      return ids;
    });
    expiredIds.push(...committed);
    for (const bookingId of committed) {
      const booking = await bookingRepository.findBookingById(bookingId);
      if (!booking) {
        continue;
      }

      pushNotificationService.notifyCustomerBookingUpdate({
        booking,
        action: "pending_expired"
      }).catch((error) => {
        console.warn("[web-push-customer-booking-expired-skipped]", error.message);
      });
    }
  }

  return expiredIds;
}

async function expirePendingBookingsForTenant(tenantId) {
  const expired = await expirePendingBookings({ tenantId });
  await notifyDueCheckInReminderBookings({ tenantId });
  return expired;
}

async function expirePendingBookingsForLocation(tenantId, locationId) {
  const expired = await expirePendingBookings({ tenantId, locationId });
  await notifyDueCheckInReminderBookings({ tenantId, locationId });
  return expired;
}

async function expirePendingBookingsForCustomer(customerUserId) {
  const expired = await expirePendingBookings({ customerUserId });
  await notifyDueCheckInReminderBookings({ customerUserId });
  return expired;
}

async function notifyDueCheckInReminderBookings(options = {}) {
  if (
    !bookingRepository.listBookingsForCheckInReminder ||
    !bookingRepository.markBookingCheckInReminderSent
  ) {
    return;
  }

  const windowBookings = await bookingRepository.listBookingsForCheckInReminder({
    ...options,
    type: "window"
  });
  for (const booking of windowBookings) {
    pushNotificationService.notifyCustomerBookingUpdate({
      booking,
      action: "check_in_window_open"
    }).catch((error) => {
      console.warn("[web-push-customer-booking-check-in-window-skipped]", error.message);
    });
    await bookingRepository.markBookingCheckInReminderSent(booking._id, "window");
  }

  const closingBookings = await bookingRepository.listBookingsForCheckInReminder({
    ...options,
    type: "closing"
  });
  for (const booking of closingBookings) {
    pushNotificationService.notifyCustomerBookingUpdate({
      booking,
      action: "check_in_closing"
    }).catch((error) => {
      console.warn("[web-push-customer-booking-check-in-closing-skipped]", error.message);
    });
    await bookingRepository.markBookingCheckInReminderSent(booking._id, "closing");
  }
}

function assertVerifiedPayloadMatchesRequest(verifiedPayload, requestBody) {
  require('./bookingSelectionServiceV4').assertVerifiedSelections(verifiedPayload,requestBody);

  const expected = {
    tenantSlug: String(requestBody.tenantSlug || "").trim().toLowerCase(),
    locationSlug: String(requestBody.locationSlug || "").trim().toLowerCase(),
    serviceSlug: vendorServiceRepository.normalizeServiceSlug(requestBody.serviceSlug),
    scheduledStartAt: String(requestBody.scheduledStartAt || "").trim(),
    bookingQuantity: normalizeBookingQuantity(requestBody.bookingQuantity),
    executionMode: normalizeExecutionMode(requestBody.executionMode)
  };

  for (const [field, value] of Object.entries(expected)) {
    const actualValue = field === "bookingQuantity"
      ? normalizeBookingQuantity(verifiedPayload[field])
      : field === "executionMode"
        ? normalizeExecutionMode(verifiedPayload[field])
      : verifiedPayload[field];
    if (actualValue !== value) {
      const error = new Error("Booking verification does not match this booking request. Please verify again.");
      error.statusCode = 400;
      throw error;
    }
  }
  const normalizeBundle = (items) => normalizeBookingBundleItems({ bundleItems: items }, expected.serviceSlug)
    .map((item) => `${item.serviceSlug}:${normalizeBookingQuantity(item.bookingQuantity)}`).join("|");
  if (normalizeBundle(verifiedPayload.bundleItems) !== normalizeBundle(requestBody.bundleItems)) {
    const error = new Error("Booking verification does not match this booking request. Please verify again.");
    error.statusCode = 400;
    throw error;
  }
}

async function sendBookingSubmittedNotification({ tenant, booking }) {
  const message = `${tenant.name}: Your booking request ${booking.reference} was submitted and is pending vendor confirmation.`;

  if (booking.customerEmail) {
    await notificationService.sendEmail({
      to: booking.customerEmail,
      ...bookingEmail({ ...booking, tenantName: tenant.name }, { subject: `${tenant.name}: booking request submitted`, message }),
      tenantId: tenant._id,
      purpose: "booking_submitted",
      metadata: { bookingId: booking._id, reference: booking.reference }
    });
  }

  if (booking.notifyBySms && booking.customerPhone) {
    await notificationService.sendSms({
      to: booking.customerPhone,
      body: message
    });
  }
}

function minutesFromTime(value) {
  const [hours, minutes] = String(value || "").split(":").map(Number);
  return hours * 60 + minutes;
}

function getLocalDateKey(date, timezone = "Asia/Manila") {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function getAvailabilityExceptionDateKey(exceptionDate) {
  if (!exceptionDate) {
    return "";
  }
  if (typeof exceptionDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(exceptionDate)) {
    return exceptionDate.slice(0, 10);
  }
  // PostgreSQL DATE values are calendar dates, not instants in the branch timezone.
  return getLocalDateKey(new Date(exceptionDate));
}

function parseDateKey(value) {
  const dateKey = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return null;
  }

  return dateKey;
}

function getWeekdayInTimezone(date, timezone = "Asia/Manila") {
  const shortDay = date.toLocaleString("en-US", { timeZone: timezone, weekday: "short" });
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(shortDay);
}

function getWeekdayForDateKey(dateKey) {
  return new Date(`${dateKey}T00:00:00Z`).getUTCDay();
}

function getLocalTimeMinutes(date, timezone = "Asia/Manila") {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value || 0);
  const minute = Number(parts.find((part) => part.type === "minute")?.value || 0);
  return hour * 60 + minute;
}

function dateKeyAndMinutesToDate(dateKey, minutes, timezone = "Asia/Manila") {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  const desiredCalendar = Date.UTC(year, month - 1, day) + minutes * 60 * 1000;
  let candidate = new Date(desiredCalendar);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(candidate);
    const actualCalendar = Date.UTC(
      Number(parts.find((part) => part.type === "year")?.value),
      Number(parts.find((part) => part.type === "month")?.value) - 1,
      Number(parts.find((part) => part.type === "day")?.value),
      Number(parts.find((part) => part.type === "hour")?.value),
      Number(parts.find((part) => part.type === "minute")?.value)
    );
    const correction = desiredCalendar - actualCalendar;
    if (!correction) return candidate;
    candidate = new Date(candidate.getTime() + correction);
  }
  // A DST spring gap has no instant for the requested local wall time.
  return null;
}

function wallClockInstants(dateKey, minutes, timezone) {
  const resolved = dateKeyAndMinutesToDate(dateKey, minutes, timezone);
  if (!resolved) return [];
  const targetDate = new Date(`${dateKey}T00:00:00Z`);
  targetDate.setUTCMinutes(targetDate.getUTCMinutes() + minutes);
  const targetKey = targetDate.toISOString().slice(0, 10);
  const targetMinute = ((minutes % 1440) + 1440) % 1440;
  const matches = new Map();
  for (const offsetMinutes of [-120, -60, -30, 0, 30, 60, 120]) {
    const instant = new Date(resolved.getTime() + offsetMinutes * 60 * 1000);
    if (getLocalDateKey(instant, timezone) === targetKey && getLocalTimeMinutes(instant, timezone) === targetMinute) {
      matches.set(instant.getTime(), instant);
    }
  }
  return [...matches.values()].sort((left, right) => left - right);
}

function rangesOverlap(startA, endA, startB, endB) {
  return startA < endB && endA > startB;
}

function isOvernightBlockForPreviousDay(block, weekday) {
  return Boolean(block.endsNextDay) && block.weekday === (weekday + 6) % 7;
}

function blockAllowsBookingOnWeekday(block, weekday, startMinutes, endMinutes, localDaySpan) {
  const open = minutesFromTime(block.startsAt);
  const close = minutesFromTime(block.endsAt);
  const endOffset = localDaySpan * 1440 + endMinutes;
  if (block.weekday === weekday) {
    const closeOffset = close + (block.endsNextDay || close <= open ? 1440 : 0);
    return startMinutes >= open && endOffset > startMinutes && endOffset <= closeOffset;
  }
  return isOvernightBlockForPreviousDay(block, weekday) && startMinutes < close &&
    endOffset > startMinutes && endOffset <= close;
}

function blockContainsLocalMinute(block, weekday, minute) {
  const { start, end } = block;
  if (block.weekday === weekday) {
    if (block.endsNextDay || start >= end) return minute >= start;
    return minute >= start && minute < end;
  }
  return isOvernightBlockForPreviousDay(block, weekday) && minute < end;
}

function storeHourWindowsForWeekday(hour, weekday) {
  if (hour.isClosed || !hour.opensAt || !hour.closesAt) return [];
  const open = minutesFromTime(hour.opensAt);
  const close = minutesFromTime(hour.closesAt);
  const windows = [];
  if (Number(hour.weekday) === weekday) {
    windows.push({ startMinutes: open, endMinutes: close <= open ? close + 1440 : close });
  }
  if (Number(hour.weekday) === (weekday + 6) % 7 && close <= open && close > 0) {
    windows.push({ startMinutes: 0, endMinutes: close });
  }
  return windows;
}

function extendLastWindowIntoNextDay(hours, dateKey, merged) {
  const last = merged.at(-1);
  if (!last || last.endMinutes < 1440) return;
  const nextDate = new Date(`${dateKey}T00:00:00Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const nextWeekday = getWeekdayForDateKey(nextDate.toISOString().slice(0, 10));
  const nextWindows = hours.flatMap((hour) => storeHourWindowsForWeekday(hour, nextWeekday))
    .sort((left, right) => left.startMinutes - right.startMinutes);
  for (const window of nextWindows) {
    const shiftedStart = window.startMinutes + 1440;
    if (shiftedStart > last.endMinutes) break;
    last.endMinutes = Math.max(last.endMinutes, window.endMinutes + 1440);
  }
}

function storeHourWindowsForDate(hours, dateKey) {
  const weekday = getWeekdayForDateKey(dateKey);
  const windows = hours.flatMap((hour) => storeHourWindowsForWeekday(hour, weekday));
  windows.sort((left, right) => left.startMinutes - right.startMinutes || left.endMinutes - right.endMinutes);
  const merged = [];
  for (const window of windows) {
    const previous = merged.at(-1);
    if (previous && window.startMinutes <= previous.endMinutes) {
      previous.endMinutes = Math.max(previous.endMinutes, window.endMinutes);
    } else {
      merged.push({ ...window });
    }
  }
  extendLastWindowIntoNextDay(hours, dateKey, merged);
  return merged;
}

function storeHoursAllowBooking({ hours, scheduledStartAt, scheduledEndAt, timezone = "Asia/Manila" }) {
  if (!hours.length) return false;
  if (scheduledEndAt <= scheduledStartAt) return false;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  const openHours = hours.filter((hour) => !hour.isClosed && hour.opensAt && hour.closesAt).map((hour) => ({
    weekday: Number(hour.weekday), open: minutesFromTime(hour.opensAt), close: minutesFromTime(hour.closesAt)
  }));
  for (let timestamp = Math.floor(scheduledStartAt.getTime() / 60_000) * 60_000;
    timestamp < scheduledEndAt.getTime(); timestamp += 60_000) {
    const parts = formatter.formatToParts(new Date(timestamp));
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
      .indexOf(parts.find((part) => part.type === "weekday")?.value);
    const minute = Number(parts.find((part) => part.type === "hour")?.value) * 60 +
      Number(parts.find((part) => part.type === "minute")?.value);
    if (!openHours.some((hour) => storeHourContainsLocalMinute(hour, weekday, minute))) return false;
  }
  return true;
}

function storeHourContainsLocalMinute(hour, weekday, minute) {
  if (hour.weekday === weekday) {
    if (hour.open < hour.close) return minute >= hour.open && minute < hour.close;
    return minute >= hour.open;
  }
  return hour.weekday === (weekday + 6) % 7 && hour.close <= hour.open &&
    hour.close > 0 && minute < hour.close;
}

async function assertAvailabilityAllowsBooking({ availability, location, service, scheduledStartAt, scheduledEndAt }) {
  const decision = await getBookingAvailabilityDecision({
    availability,
    location,
    service,
    scheduledStartAt,
    scheduledEndAt
  });

  if (!decision.allowed) {
    const error = new Error(decision.message);
    error.statusCode = 409;
    throw error;
  }

  return decision;
}

async function assertServiceScheduleAvailability({ tenant, location, service, scheduledStartAt, scheduledEndAt }) {
  const availability = await vendorAvailabilityRepository.listAvailabilityByLocation(
    tenant._id,
    location._id
  );
  return assertAvailabilityAllowsBooking({ availability, location, service, scheduledStartAt, scheduledEndAt });
}

function bookingCrossesClockShift({ scheduledStartAt, scheduledEndAt, dateKey, endDateKey, startMinutes, endMinutes }) {
  const wallElapsed = Date.parse(`${endDateKey}T00:00:00Z`) - Date.parse(`${dateKey}T00:00:00Z`) +
    (endMinutes - startMinutes) * 60_000;
  return Math.abs(wallElapsed - (scheduledEndAt.getTime() - scheduledStartAt.getTime())) >= 30_000;
}

function exceptionContainsLocalMinute({ exceptionDate, start, end, followingDate }, instant, formatter) {
  const parts = formatter.formatToParts(instant);
  const localDate = `${parts.find((part) => part.type === "year")?.value}-${parts.find((part) => part.type === "month")?.value}-${parts.find((part) => part.type === "day")?.value}`;
  const minute = Number(parts.find((part) => part.type === "hour")?.value) * 60 +
    Number(parts.find((part) => part.type === "minute")?.value);
  if (start < end) return localDate === exceptionDate && minute >= start && minute < end;
  return (localDate === exceptionDate && minute >= start) || (localDate === followingDate && minute < end);
}

function actualMinutesMatch({ scheduledStartAt, scheduledEndAt, requireAll, contains }) {
  let occupied = false;
  for (let timestamp = Math.floor(scheduledStartAt.getTime() / 60_000) * 60_000;
    timestamp < scheduledEndAt.getTime(); timestamp += 60_000) {
    occupied = true;
    const matches = contains(new Date(timestamp));
    if (requireAll && !matches) return false;
    if (!requireAll && matches) return true;
  }
  return requireAll && occupied;
}

function actualMinutesMatchException({ exception, scheduledStartAt, scheduledEndAt, timezone, requireAll }) {
  const exceptionDate = getAvailabilityExceptionDateKey(exception.exceptionDate);
  if (!exceptionDate) return false;
  if (!exception.startsAt || !exception.endsAt) {
    const firstDate = getLocalDateKey(scheduledStartAt, timezone);
    const lastDate = getLocalDateKey(new Date(scheduledEndAt.getTime() - 1), timezone);
    if (requireAll) return firstDate === exceptionDate && lastDate === exceptionDate;
    if (exceptionDate < firstDate || exceptionDate > lastDate) return false;
    const noon = dateKeyAndMinutesToDate(exceptionDate, 12 * 60, timezone);
    if (noon && getLocalDateKey(noon, timezone) === exceptionDate) return true;
  }
  const start = exception.startsAt ? minutesFromTime(exception.startsAt) : 0;
  const end = exception.endsAt ? minutesFromTime(exception.endsAt) : 1440;
  const followingDate = new Date(Date.parse(`${exceptionDate}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const rule = { exceptionDate, start, end, followingDate };
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return actualMinutesMatch({ scheduledStartAt, scheduledEndAt, requireAll,
    contains: (instant) => exceptionContainsLocalMinute(rule, instant, formatter) });
}

function blockFitsBooking({ block, clockShift, scheduledStartAt, scheduledEndAt, timezone, weekday, startMinutes, endMinutes, localDaySpan }) {
  if (clockShift) {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const rule = { ...block, start: minutesFromTime(block.startsAt), end: minutesFromTime(block.endsAt) };
    return actualMinutesMatch({ scheduledStartAt, scheduledEndAt, requireAll: true,
      contains: (instant) => {
        const parts = formatter.formatToParts(instant);
        const localWeekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
          .indexOf(parts.find((part) => part.type === "weekday")?.value);
        const localMinute = Number(parts.find((part) => part.type === "hour")?.value) * 60 +
          Number(parts.find((part) => part.type === "minute")?.value);
        return blockContainsLocalMinute(rule, localWeekday, localMinute);
      } });
  }
  return blockAllowsBookingOnWeekday(block, weekday, startMinutes, endMinutes, localDaySpan);
}

function findBlockingException({ exceptions, serviceId, scheduledStartAt, scheduledEndAt, timezone, dateKey, endDateKey }) {
  const priorDateKey = new Date(Date.parse(`${dateKey}T00:00:00Z`) - 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  return exceptions.find((exception) => {
    if (exception.isAvailable || (exception.serviceId && String(exception.serviceId) !== String(serviceId))) return false;
    const exceptionDate = getAvailabilityExceptionDateKey(exception.exceptionDate);
    if (!exceptionDate || exceptionDate < priorDateKey || exceptionDate > endDateKey) return false;
    return actualMinutesMatchException({ exception, scheduledStartAt, scheduledEndAt, timezone, requireAll: false });
  });
}

function availableExceptionFitsBooking({ exception, scheduledStartAt, scheduledEndAt, timezone }) {
  return actualMinutesMatchException({ exception, scheduledStartAt, scheduledEndAt, timezone, requireAll: true });
}

async function getBookingAvailabilityDecision({ availability, location, service, scheduledStartAt, scheduledEndAt, client, storeHours }) {
  const timezone = location?.timezone || "Asia/Manila";
  const dateKey = getLocalDateKey(scheduledStartAt, timezone);
  const endDateKey = getLocalDateKey(scheduledEndAt, timezone);
  const startMinutes = getLocalTimeMinutes(scheduledStartAt, timezone);
  const endMinutes = getLocalTimeMinutes(scheduledEndAt, timezone);
  const localDaySpan = (Date.parse(`${endDateKey}T00:00:00Z`) - Date.parse(`${dateKey}T00:00:00Z`)) / 86_400_000;
  const clockShift = bookingCrossesClockShift({
    scheduledStartAt, scheduledEndAt, dateKey, endDateKey,
    startMinutes, endMinutes
  });
  const hours = storeHours || (typeof storeLocationRepository.listHoursByLocationId === "function"
    ? await storeLocationRepository.listHoursByLocationId(location._id, { client })
    : []);
  const fitsStoreHours = !hours.length || storeHoursAllowBooking({ hours, scheduledStartAt, scheduledEndAt, timezone });
  const matchingExceptions = availability.exceptions.filter((exception) =>
    getAvailabilityExceptionDateKey(exception.exceptionDate) === dateKey &&
      (!exception.serviceId || String(exception.serviceId) === String(service._id))
  );

  const blockingException = findBlockingException({
    exceptions: availability.exceptions, serviceId: service._id,
    scheduledStartAt, scheduledEndAt, timezone, dateKey,
    endDateKey: getLocalDateKey(new Date(scheduledEndAt.getTime() - 1), timezone)
  });
  if (blockingException) {
    return {
      allowed: false,
      message: "That date or time is not available for booking."
    };
  }

  const availableException = matchingExceptions.find((exception) =>
    exception.isAvailable &&
      availableExceptionFitsBooking({ exception, scheduledStartAt, scheduledEndAt, timezone })
  );
  if (availableException && fitsStoreHours) {
    return {
      allowed: true,
      capacity: availableException.capacity || 1,
      capacityScope: availableException.serviceId ? "service" : "location"
    };
  }

  const activeBlocks = availability.blocks.filter((block) => block.isActive);
  const weekday = getWeekdayInTimezone(scheduledStartAt, timezone);
  const matchingBlock = activeBlocks.find((block) =>
      (!block.serviceId || String(block.serviceId) === String(service._id)) &&
      blockFitsBooking({ block, clockShift, scheduledStartAt, scheduledEndAt, timezone, weekday,
        startMinutes, endMinutes, localDaySpan })
  );

  if (!activeBlocks.length) {
    if (hours.length && fitsStoreHours) {
      return {
        allowed: true,
        capacity: 1,
        capacityScope: "service"
      };
    }
  }

  if (!matchingBlock) {
    return {
      allowed: false,
      message: "The selected time is outside the vendor's availability."
    };
  }

  if (!fitsStoreHours) {
    return {
      allowed: false,
      message: "The selected time is outside the vendor's business hours."
    };
  }

  return {
    allowed: true,
    capacity: matchingBlock.capacity || 1,
    capacityScope: matchingBlock.serviceId ? "service" : "location"
  };
}

function buildAvailabilityWindows({ availability, hours, service, location, dateKey }) {
  const weekday = getWeekdayForDateKey(dateKey);
  const activeBlocks = availability.blocks.filter((block) => block.isActive);
  const windows = [];

  if (activeBlocks.length) {
    for (const block of activeBlocks) {
      if (block.serviceId && String(block.serviceId) !== String(service._id)) {
        continue;
      }
      if (block.weekday === weekday) {
        windows.push({
          startsAt: block.startsAt,
          endsAt: block.endsAt,
          endsNextDay: Boolean(block.endsNextDay),
          capacity: block.capacity || 1,
          capacityScope: block.serviceId ? "service" : "location"
        });
      }
      if (isOvernightBlockForPreviousDay(block, weekday)) {
        windows.push({
          startsAt: "00:00",
          endsAt: block.endsAt,
          capacity: block.capacity || 1,
          capacityScope: block.serviceId ? "service" : "location"
        });
      }
    }
  } else {
    for (const hour of storeHourWindowsForDate(hours, dateKey)) {
      windows.push({
        startsAt: `${String(Math.floor(hour.startMinutes / 60)).padStart(2, "0")}:${String(hour.startMinutes % 60).padStart(2, "0")}`,
        endsAt: `${String(Math.floor(hour.endMinutes % 1440 / 60)).padStart(2, "0")}:${String(hour.endMinutes % 60).padStart(2, "0")}`,
        endsNextDay: hour.endMinutes >= 1440,
        capacity: 1,
        capacityScope: "service"
      });
    }
  }

  for (const exception of availability.exceptions) {
    if (
      getAvailabilityExceptionDateKey(exception.exceptionDate) !== dateKey ||
      !exception.isAvailable ||
      (exception.serviceId && String(exception.serviceId) !== String(service._id)) ||
      !exception.startsAt ||
      !exception.endsAt
    ) {
      continue;
    }

    windows.push({
      startsAt: exception.startsAt,
      endsAt: exception.endsAt,
      capacity: exception.capacity || 1,
      capacityScope: exception.serviceId ? "service" : "location"
    });
  }

  return windows
    .map((window) => ({
      startMinutes: minutesFromTime(window.startsAt),
      endMinutes: minutesFromTime(window.endsAt) + (window.endsNextDay ? 24 * 60 : 0),
      capacity: window.capacity,
      capacityScope: window.capacityScope,
      locationId: location._id
    }))
    .filter((window) => window.startMinutes < window.endMinutes);
}

function normalizeExecutionMode(value) {
  const executionMode = String(value || "parallel").trim().toLowerCase();
  if (!["parallel", "sequential"].includes(executionMode)) {
    const error = new Error("executionMode must be either parallel or sequential.");
    error.statusCode = 400;
    throw error;
  }
  return executionMode;
}

function normalizeComposedPlanItems(itemsValue) {
  if (!Array.isArray(itemsValue) || !itemsValue.length) {
    const error = new Error("items must contain at least one service.");
    error.statusCode = 400;
    throw error;
  }
  if (itemsValue.length > 12) {
    const error = new Error("A composed visit can contain at most 12 services.");
    error.statusCode = 400;
    throw error;
  }

  const seen = new Set();
  return itemsValue.map((item, sortOrder) => {
    const serviceSlug = vendorServiceRepository.normalizeServiceSlug(item?.serviceSlug);
    if (!serviceSlug || seen.has(serviceSlug)) {
      const error = new Error("Composed visit services must be unique.");
      error.statusCode = 400;
      throw error;
    }
    seen.add(serviceSlug);
    return { serviceSlug, bookingQuantity: item?.bookingQuantity, sortOrder };
  });
}

function completedPlanLookups(results) {
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  return results.map(result => result.value);
}

async function loadComposedBookingPlan({ tenant, location, items: itemValues, executionMode: executionModeValue, client, existingBooking, resourceSelectionV4 = false }) {
  const executionMode = normalizeExecutionMode(executionModeValue);
  const requestedItems = normalizeComposedPlanItems(itemValues);
  // Drain all bounded read requests before propagating failure, especially when
  // one transaction client is shared with the enclosing booking writer.
  const services = completedPlanLookups(await Promise.allSettled(requestedItems.map((item, index) =>
    existingBooking ? vendorServiceRepository.findServiceByTenantAndId(tenant._id,
      existingBooking.bundleItems?.[index]?.serviceId || existingBooking.serviceId, { client })
      : vendorServiceRepository.findServiceByTenantAndSlug(tenant._id, item.serviceSlug, { client }))));
  if (services.some(service => !service?.isActive)) {
    const error = new Error("A selected service was not found.");
    error.statusCode = 404;
    throw error;
  }
  const locationServices = completedPlanLookups(await Promise.allSettled(services.map(service =>
    getLocationServiceForBooking(tenant._id, location._id, service, { client }))));
  if (locationServices.some(service => !service?.isActive)) {
    const error = new Error("A selected service is not available at this location.");
    error.statusCode = 404;
    throw error;
  }
  const items = [];
  for (const [index, requestedItem] of requestedItems.entries()) {
    const service = services[index];
    const locationService = locationServices[index];
    const frozenServiceId = existingBooking?.bundleItems?.[index]?.serviceId || existingBooking?.serviceId;
    if (frozenServiceId && String(frozenServiceId) !== String(service._id)) {
      const error = new Error("The selected booking service changed. Refresh the booking.");
      error.statusCode = 409;
      throw error;
    }

    const bookingQuantity = resourceSelectionV4 ? 1 : existingBooking ? normalizeBookingQuantity(requestedItem.bookingQuantity)
      : normalizeServiceBookingQuantity(service, requestedItem.bookingQuantity);
    if (!existingBooking) assertManualPaymentDestinationAvailable({ service, location });
    items.push({
      service,
      locationService,
      bookingQuantity,
      durationMinutes: existingBooking ? frozenBookingDuration(existingBooking, index) : getBookingDurationMinutes(service, bookingQuantity),
      sortOrder: requestedItem.sortOrder
    });
  }

  if (!existingBooking && !resourceSelectionV4 && new Set(items.map((item) => Boolean(item.service.manualPaymentRequired))).size > 1) {
    const error = new Error("Selected services must use the same payment requirement.");
    error.statusCode = 400;
    throw error;
  }

  return { executionMode, items };
}

function frozenBookingDuration(booking, index) {
  const frozen = booking.bundleItems?.[index] || booking;
  const duration = (new Date(frozen.scheduledEndAt) - new Date(frozen.scheduledStartAt)) / 60000;
  if (!Number.isFinite(duration) || duration <= 0) {
    const error = new Error("Booking item interval is unavailable. Refresh the booking.");
    error.statusCode = 409;
    throw error;
  }
  return duration;
}

function selectedBookingItems(booking) {
  return booking.bundleItems?.length ? booking.bundleItems.map((item, sortOrder) => ({
    serviceSlug: item.serviceSlug, bookingQuantity: item.bookingQuantity, sortOrder
  })) : [{ serviceSlug: booking.serviceSlug, bookingQuantity: booking.bookingQuantity, sortOrder: 0 }];
}

function applySelectionDurations(plan,snapshot){
  const roots=snapshot.captured.serviceSelections;
  if(roots.length!==plan.items.length||plan.items.some((item,index)=>String(item.service._id)!==roots[index].serviceId))
    throw Object.assign(new Error('The selected resources must match the booking services in order.'),{statusCode:400,code:'BOOKING_SELECTION_SERVICE_MISMATCH'});
  const executionMode=snapshot.executionMode||plan.executionMode;
  const serviceStages=executionMode==='sequential'&&snapshot.captured.items.every(leaf=>leaf.bookingScheduleVersion===2);
  return{...plan,executionMode,items:plan.items.map((item,index)=>{const leaves=snapshot.captured.items.filter(leaf=>leaf.serviceSelectionId===roots[index].serviceSelectionId);
    const resources=leaves.filter(leaf=>leaf.selectionKind==='resource');
    if(!resources.length)throw Object.assign(new Error('The selected resources must match the booking services in order.'),{statusCode:400,code:'BOOKING_SELECTION_SERVICE_MISMATCH'});
    const durations=resources.map(leaf=>leaf.durationMinutes);
    const durationMinutes=serviceStages?Math.max(...leaves.map(leaf=>leaf.durationMinutes))
      :executionMode==='sequential'?durations.reduce((sum,duration)=>sum+duration,0):Math.max(...durations);
    return{...item,bookingQuantity:1,durationMinutes};})};
}
function materializeComposedPlanAt({ plan, scheduledStartAt }) {
  let cursorAt = new Date(scheduledStartAt);
  const items = plan.items.map((item) => {
    const itemStartAt = plan.executionMode === "sequential" ? new Date(cursorAt) : new Date(scheduledStartAt);
    const itemEndAt = new Date(itemStartAt.getTime() + item.durationMinutes * 60 * 1000);
    if (plan.executionMode === "sequential") {
      cursorAt = itemEndAt;
    }
    return {
      ...item,
      scheduledStartAt: itemStartAt,
      scheduledEndAt: itemEndAt
    };
  });
  const scheduledEndAt = new Date(Math.max(...items.map((item) => item.scheduledEndAt.getTime())));
  return { ...plan, items, scheduledStartAt: new Date(scheduledStartAt), scheduledEndAt };
}

function snapshotBookingBundleItems(plan) {
  return plan.items.map((item) => ({
    serviceId: item.service._id,
    serviceName: item.service.name,
    serviceSlug: item.service.slug,
    bookingQuantity: item.bookingQuantity,
    priceAmountCents: Number(item.service.priceAmountCents || 0) * item.bookingQuantity,
    currency: item.service.currency || "PHP",
    scheduledStartAt: item.scheduledStartAt.toISOString(),
    scheduledEndAt: item.scheduledEndAt.toISOString(),
    sortOrder: item.sortOrder
  }));
}
function applyQuotedBundlePrices(items,quote){
 if(!quote)return items;
 const byService=new Map(quote.lines.map(line=>[String(line.serviceId),line.amountCents]));
 const priced=items.map(item=>({...item,priceAmountCents:byService.get(String(item.serviceId))}));
 const total=priced.reduce((sum,item)=>sum+item.priceAmountCents,0);
 if(priced.some(item=>!Number.isSafeInteger(item.priceAmountCents)||item.priceAmountCents<0)
   ||!Number.isSafeInteger(total)||total!==quote.totalCents||priced.length!==quote.lines.length)
   throw Object.assign(new Error('The booking price is unavailable. Review your choices.'),{statusCode:409,code:'BOOKING_PRICE_UNAVAILABLE'});
 return priced;
}

async function evaluateComposedPlanAvailability({ tenant, location, availability, plan, excludeBookingId, client, storeHours }) {
  const allocations = [];
  let remainingCapacity = Number.POSITIVE_INFINITY;
  for (const item of plan.items) {
    const decision = await getBookingAvailabilityDecision({
      availability,
      location,
      service: item.service,
      scheduledStartAt: item.scheduledStartAt,
      scheduledEndAt: item.scheduledEndAt,
      client,
      storeHours
    });
    if (!decision.allowed) {
      return { available: false, reason: "outside_availability", message: decision.message };
    }

    const capacity = resolveEffectiveCapacity(item.locationService.capacity || 1, decision.capacity || 1);
    const capacityScope = decision.capacityScope || "service";
    const serviceId = getBookingCapacityServiceId(item.service, capacityScope);
    const activeCount = await bookingRepository.countOverlappingActiveBookings(tenant._id, {
      locationId: location._id,
      serviceId,
      startsAt: item.scheduledStartAt.toISOString(),
      endsAt: item.scheduledEndAt.toISOString(),
      excludeBookingId,
      client
    });
    const activeHoldCount = 0;
    const plannedCount = allocations.filter((allocation) =>
      String(allocation.serviceId || "") === String(serviceId || "") &&
      rangesOverlap(
        item.scheduledStartAt.getTime(),
        item.scheduledEndAt.getTime(),
        allocation.scheduledStartAt.getTime(),
        allocation.scheduledEndAt.getTime()
      )
    ).length;
    const itemRemainingCapacity = capacity - activeCount - activeHoldCount - plannedCount;
    if (itemRemainingCapacity <= 0) {
      return { available: false, reason: "capacity_full" };
    }
    allocations.push({ serviceId, scheduledStartAt: item.scheduledStartAt, scheduledEndAt: item.scheduledEndAt });
    remainingCapacity = Math.min(remainingCapacity, itemRemainingCapacity);
  }
  return { available: true, remainingCapacity };
}

async function evaluateComposedBookingSlots({
  tenantSlug: tenantSlugValue,
  locationSlug: locationSlugValue,
  date,
  items,
  executionMode,
  includeUnavailableSlots = false,
  excludeBookingId,
  slotIntervalMinutes: slotIntervalMinutesValue,
  requirePublicVendor = true,
  existingBooking
}) {
  const tenantSlug = String(tenantSlugValue || "").trim().toLowerCase();
  const locationSlug = String(locationSlugValue || "").trim().toLowerCase();
  const dateKey = parseDateKey(date);
  if (!tenantSlug || !locationSlug || !dateKey) {
    const error = new Error("tenantSlug, locationSlug, and date are required.");
    error.statusCode = 400;
    throw error;
  }

  const tenant = await tenantRepository.findTenantBySlug(tenantSlug, { activeOnly: true });
  if (!tenant || (requirePublicVendor && (!tenant.publicProfileEnabled || tenant.vendorApprovalStatus !== "approved"))) {
    const error = new Error("Vendor not found.");
    error.statusCode = 404;
    throw error;
  }
  if (requirePublicVendor) {
    await entitlementAdmissionService.admit({ tenantId: tenant._id, featureKey: "booking" });
  }
  const location = await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, locationSlug);
  if (!location || !location.isActive) {
    const error = new Error("Location not found.");
    error.statusCode = 404;
    throw error;
  }

  if (!existingBooking) await require('./resourceBookingPriceAdmission').assertLegacyAllowed(
    db.pool, {tenantId:String(tenant._id),locationId:String(location._id)},
    (items||[]).map(item=>item?.serviceSlug));

  const plan = await loadComposedBookingPlan({ tenant, location, items, executionMode, existingBooking });
  const slotIntervalMinutes = Number(slotIntervalMinutesValue || (plan.items.length === 1 ? plan.items[0].durationMinutes : 30));
  if (!Number.isInteger(slotIntervalMinutes) || slotIntervalMinutes < 15 || slotIntervalMinutes > 24 * 60) {
    const error = new Error("slotIntervalMinutes must be between 15 and 1440 minutes.");
    error.statusCode = 400;
    throw error;
  }

  await expirePendingBookingsForTenant(tenant._id);
  const availability = await vendorAvailabilityRepository.listAvailabilityByLocation(tenant._id, location._id);
  const hours = await storeLocationRepository.listHoursByLocationId(location._id);
  const windows = buildAvailabilityWindows({ availability, hours, service: plan.items[0].service, location, dateKey });
  const slots = [];
  const unavailableReasons = new Set();
  for (const window of windows) {
    for (let startMinutes = window.startMinutes; startMinutes < window.endMinutes; startMinutes += slotIntervalMinutes) {
      for (const scheduledStartAt of wallClockInstants(dateKey, startMinutes, location.timezone || "Asia/Manila")) {
        if (scheduledStartAt.getTime() <= Date.now()) continue;
        const materializedPlan = materializeComposedPlanAt({ plan, scheduledStartAt });
        const result = await evaluateComposedPlanAvailability({
          tenant, location, availability, plan: materializedPlan, excludeBookingId, storeHours: hours
        });
        if (!result.available) {
          unavailableReasons.add(result.reason);
          if (includeUnavailableSlots && result.reason === "capacity_full") {
            slots.push({
              startAt: materializedPlan.scheduledStartAt.toISOString(),
              endAt: materializedPlan.scheduledEndAt.toISOString(),
              remainingCapacity: 0,
              isAvailable: false,
              disabledReason: result.reason,
              executionMode: materializedPlan.executionMode,
              items: materializedPlan.items.map((item) => ({
                serviceSlug: item.service.slug,
                bookingQuantity: item.bookingQuantity,
                startAt: item.scheduledStartAt.toISOString(),
                endAt: item.scheduledEndAt.toISOString(),
                sortOrder: item.sortOrder
              }))
            });
          }
          continue;
        }
        slots.push({
          startAt: materializedPlan.scheduledStartAt.toISOString(),
          endAt: materializedPlan.scheduledEndAt.toISOString(),
          remainingCapacity: result.remainingCapacity,
          isAvailable: true,
          executionMode: materializedPlan.executionMode,
          items: materializedPlan.items.map((item) => ({
            serviceSlug: item.service.slug,
            bookingQuantity: item.bookingQuantity,
            startAt: item.scheduledStartAt.toISOString(),
            endAt: item.scheduledEndAt.toISOString(),
            sortOrder: item.sortOrder
          }))
        });
      }
    }
  }
  const slotsByStart = new Map();
  for (const slot of slots) {
    const existing = slotsByStart.get(slot.startAt);
    if (!existing || Number(slot.remainingCapacity) > Number(existing.remainingCapacity)) {
      slotsByStart.set(slot.startAt, slot);
    }
  }
  return {
    slots: [...slotsByStart.values()].sort((left, right) => left.startAt.localeCompare(right.startAt)),
    unavailableReasons: [...unavailableReasons].sort((left, right) => {
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    })
  };
}

async function assertComposedBookingPlanAt({
  tenant,
  location,
  items,
  executionMode,
  scheduledStartAt,
  excludeBookingId
}) {
  const startAt = normalizeDateTime(scheduledStartAt);
  if (!startAt) {
    const error = new Error("scheduledStartAt must be a valid date and time.");
    error.statusCode = 400;
    throw error;
  }
  const plan = materializeComposedPlanAt({
    plan: await loadComposedBookingPlan({ tenant, location, items, executionMode }),
    scheduledStartAt: startAt
  });
  const availability = await vendorAvailabilityRepository.listAvailabilityByLocation(tenant._id, location._id);
  const result = await evaluateComposedPlanAvailability({
    tenant,
    location,
    availability,
    plan,
    excludeBookingId
  });
  if (!result.available) {
    const error = new Error(
      result.reason === "capacity_full"
        ? "This slot is no longer available. Please choose another time."
        : result.message || "The selected time is outside the vendor's availability."
    );
    error.statusCode = 409;
    throw error;
  }
  return plan;
}

async function listBookingSlots({
  tenantSlug: tenantSlugValue,
  locationSlug: locationSlugValue,
  serviceSlug: serviceSlugValue,
  date,
  bookingQuantity: bookingQuantityValue,
  excludeBookingId,
  slotIntervalMinutes: slotIntervalMinutesValue,
  requirePublicVendor = true
}) {
  const serviceSlug = vendorServiceRepository.normalizeServiceSlug(serviceSlugValue);
  if (!serviceSlug) {
    const error = new Error("tenantSlug, locationSlug, serviceSlug, and date are required.");
    error.statusCode = 400;
    throw error;
  }
  const result = await evaluateComposedBookingSlots({
    tenantSlug: tenantSlugValue,
    locationSlug: locationSlugValue,
    date,
    items: [{ serviceSlug, bookingQuantity: bookingQuantityValue }],
    executionMode: "parallel",
    excludeBookingId,
    includeUnavailableSlots: true,
    slotIntervalMinutes: slotIntervalMinutesValue,
    requirePublicVendor
  });
  return result.slots.map(({ executionMode: _executionMode, items: _items, ...slot }) => slot);
}

function groupFundedWindowSlots({ window, dateKey, timezone, durationMinutes, hours }) {
  const slots = [];
  for (let minute = window.startMinutes; minute < window.endMinutes; minute += 30) {
    for (const startAt of wallClockInstants(dateKey, minute, timezone)) {
      const endAt = new Date(startAt.getTime() + durationMinutes * 60 * 1000);
      if (startAt.getTime() > Date.now() && storeHoursAllowBooking({ hours, scheduledStartAt: startAt, scheduledEndAt: endAt, timezone })) {
        slots.push({
          startAt: startAt.toISOString(), endAt: endAt.toISOString(),
          remainingCapacity: 1, isAvailable: true
        });
      }
    }
  }
  return slots;
}

async function listGroupFundedCandidateSlots({ tenantSlug: tenantSlugValue, locationSlug: locationSlugValue, date, durationMinutes: durationMinutesValue }) {
  const tenantSlug = String(tenantSlugValue || "").trim().toLowerCase();
  const locationSlug = String(locationSlugValue || "").trim().toLowerCase();
  const dateKey = parseDateKey(date);
  const durationMinutes = Number(durationMinutesValue || 60);
  if (!tenantSlug || !locationSlug || !dateKey) {
    const error = new Error("tenantSlug, locationSlug, and date are required.");
    error.statusCode = 400;
    throw error;
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes < 30 || durationMinutes > 24 * 60) {
    const error = new Error("durationMinutes must be between 30 and 1440.");
    error.statusCode = 400;
    throw error;
  }

  const tenant = await tenantRepository.findTenantBySlug(tenantSlug, { activeOnly: true });
  if (!tenant || !tenant.publicProfileEnabled || tenant.vendorApprovalStatus !== "approved") {
    const error = new Error("Vendor not found.");
    error.statusCode = 404;
    throw error;
  }
  await entitlementAdmissionService.admit({ tenantId: tenant._id, featureKey: "booking" });
  const location = await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, locationSlug);
  if (!location || !location.isActive) {
    const error = new Error("Location not found.");
    error.statusCode = 404;
    throw error;
  }

  const hours = await storeLocationRepository.listHoursByLocationId(location._id);
  const timezone = location.timezone || "Asia/Manila";
  const slots = new Map();
  for (const window of storeHourWindowsForDate(hours, dateKey)) {
    for (const slot of groupFundedWindowSlots({ window, dateKey, timezone, durationMinutes, hours })) {
      slots.set(slot.startAt, slot);
    }
  }
  return [...slots.values()].sort((left, right) => left.startAt.localeCompare(right.startAt));
}

async function listVendorBookingRescheduleSlots({ tenant, bookingId, date }) {
  const booking = await bookingRepository.findBookingById(bookingId);
  assertBookingBelongsToTenantLocation(booking, tenant);

  if (!["pending", "confirmed", "rescheduled"].includes(booking.status)) {
    const error = new Error("This booking can no longer be rescheduled.");
    error.statusCode = 409;
    throw error;
  }

  if(booking.selectionContractVersion===4)return (await require('./bookingSelectionServiceV4').slots(db.pool,{tenantId:booking.tenantId,locationId:booking.locationId},{date},booking)).slots;
  const result = await evaluateComposedBookingSlots({
    tenantSlug: tenant.slug, locationSlug: booking.locationSlug, date,
    items: selectedBookingItems(booking), executionMode: booking.executionMode || "parallel",
    existingBooking: booking, excludeBookingId: booking._id, includeUnavailableSlots: true, requirePublicVendor: false
  });
  return result.slots.map(({ executionMode: _executionMode, items: _items, ...slot }) => slot);
}

function snapshotVendorGuestLegacyItems(plan) {
  return snapshotBookingBundleItems(plan).map((item, index) => ({
    ...item,
    priceAmountCents: Number(plan.items[index].locationService.priceAmountCents ?? plan.items[index].service.priceAmountCents ?? 0) * item.bookingQuantity
  }));
}

function vendorGuestLegacyQuote(plan) {
  const lines = snapshotVendorGuestLegacyItems(plan).map(item => ({
    serviceSlug: item.serviceSlug, bookingQuantity: item.bookingQuantity,
    amountCents: item.priceAmountCents, currency: item.currency,
    scheduledStartAt: item.scheduledStartAt, scheduledEndAt: item.scheduledEndAt
  }));
  const totalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
  if (lines.some(line => !Number.isSafeInteger(line.amountCents) || line.amountCents < 0)
    || !Number.isSafeInteger(totalCents) || new Set(lines.map(line => line.currency)).size !== 1) {
    throw Object.assign(new Error('The booking price is unavailable. Review your choices.'), { statusCode: 409, code: 'BOOKING_PRICE_UNAVAILABLE' });
  }
  const paymentRequired = plan.items.some(item => item.service.manualPaymentRequired);
  return { contractVersion: 1, executionMode: plan.executionMode, totalCents, lines, ...(paymentRequired ? { paymentRequired } : {}) };
}

async function quoteVendorGuestBooking({ tenant, location, body }) {
  const serviceSlug = vendorServiceRepository.normalizeServiceSlug(body.serviceSlug);
  const scheduledStartAt = normalizeDateTime(body.scheduledStartAt);
  if (!serviceSlug || !scheduledStartAt || scheduledStartAt.getTime() <= Date.now()) {
    throw Object.assign(new Error('Choose a service and a future appointment time.'), { statusCode: 400 });
  }
  const items = normalizeBookingBundleItems(body, serviceSlug);
  if (items[0]?.serviceSlug !== serviceSlug) {
    throw Object.assign(new Error('The selected service must be the first item in the booking bundle.'), { statusCode: 400 });
  }
  const scope = { tenantId: String(tenant._id), locationId: String(location._id) };
  await require('./resourceBookingPriceAdmission').assertLegacyAllowed(db.pool, scope, items.map(item => item.serviceSlug));
  const v4 = require('./bookingSelectionServiceV4');
  if (v4.enabled()) {
    const readiness = await v4.readiness(db.pool, scope);
    if (items.some(item => readiness.rows?.some(row => row.slug === item.serviceSlug))) {
      throw Object.assign(new Error('Choose resources and duration in the resource booking form for this service.'), { statusCode: 409, code: 'BOOKING_RESOURCE_SELECTION_REQUIRED' });
    }
  }
  const plan = await loadComposedBookingPlan({ tenant, location, items, executionMode: body.executionMode });
  const quote = vendorGuestLegacyQuote(materializeComposedPlanAt({ plan, scheduledStartAt }));
  assertManualPaymentDestinationAvailable({ service: { manualPaymentRequired: quote.paymentRequired }, location });
  return quote;
}

async function quoteVendorGuestResourceBooking({ scope, location, body }) {
  const v4 = require('./bookingSelectionServiceV4');
  const selection = await v4.capturePlan(db.pool, scope, body);
  assertManualPaymentDestinationAvailable({ service: { manualPaymentRequired: selection.paymentRequired }, location });
  const quote = await v4.quote(db.pool, scope, body);
  return selection.paymentRequired ? { ...quote, paymentRequired: true } : quote;
}

async function assertVendorGuestReadiness({ client, scope, items, isV4, v4 }) {
  if (isV4) return v4.assertReady(client, scope);
  await require('./resourceBookingPriceAdmission').assertLegacyAllowed(client, scope, items.map(item => item.serviceSlug));
  if (v4.enabled()) {
    const readiness = await v4.readiness(client, scope);
    if (items.some(item => readiness.rows?.some(row => row.slug === item.serviceSlug))) {
      throw Object.assign(new Error('Choose resources and duration in the resource booking form for this service.'), { statusCode: 409, code: 'BOOKING_RESOURCE_SELECTION_REQUIRED' });
    }
  }
}

function assertVendorGuestReviewedQuote(v4, quote, reviewedQuote) {
  if (!reviewedQuote || v4.commandHash('quote', quote) !== v4.commandHash('quote', reviewedQuote)) {
    throw Object.assign(new Error('The service price changed. Review the booking again.'), { statusCode: 409, code: 'BOOKING_PRICE_CHANGED' });
  }
}

async function prepareVendorGuestPlan({ client, scope, tenant, location, items, isV4, body, executionMode, scheduledStartAt, v4 }) {
  await assertVendorGuestReadiness({ client, scope, items, isV4, v4 });
  const selection = isV4 ? await v4.capturePlan(client, scope, body) : null;
  const quote = isV4 ? await v4.quote(client, scope, body) : null;
  const composed = await loadComposedBookingPlan({ tenant, location, items, executionMode, client, resourceSelectionV4: isV4 });
  const paymentRequired = isV4 ? selection.paymentRequired : composed.items.some(item => item.service.manualPaymentRequired);
  assertManualPaymentDestinationAvailable({ service: { manualPaymentRequired: paymentRequired }, location });
  if (isV4) assertVendorGuestReviewedQuote(v4, paymentRequired ? { ...quote, paymentRequired } : quote, body.reviewedQuote);
  const plan = materializeComposedPlanAt({ plan: selection ? applySelectionDurations(composed, selection) : composed, scheduledStartAt });
  if (!isV4) assertVendorGuestReviewedQuote(v4, vendorGuestLegacyQuote(plan), body.reviewedQuote);
  if (!isV4) {
    const availability = await vendorAvailabilityRepository.listAvailabilityByLocation(tenant._id, location._id, { client });
    const decision = await evaluateComposedPlanAvailability({ tenant, location, availability, plan, client });
    if (!decision.available) throw Object.assign(new Error(decision.message || 'This slot is no longer available.'), { statusCode: 409 });
  }
  return { selection, quote, plan, paymentRequired };
}

async function resolveVendorBookingCustomer(client, tenantId, body) {
  let contact = { name: body.customerName, email: body.customerEmail, phone: body.customerPhone, userId: null };
  if (body.customerRecord != null) {
    const { source, id } = body.customerRecord;
    if (!["booking", "ticket"].includes(source) || typeof id !== "string" || !/^[1-9]\d{0,18}$/u.test(id)
      || BigInt(id) > 9223372036854775807n) {
      throw Object.assign(new Error("Choose a valid customer record."), { statusCode: 400 });
    }
    contact = await vendorBookingCustomers.find(tenantId, { source, id }, client);
    if (!contact) throw Object.assign(new Error("That customer record is unavailable for this business."), { statusCode: 404 });
  }
  const customerName = String(contact.name || "").trim();
  const customerEmail = String(contact.email || "").trim().toLowerCase();
  if (!customerName || customerName.length > 200) {
    throw Object.assign(new Error("Enter a customer name of up to 200 characters."), { statusCode: 400 });
  }
  if (customerEmail && (customerEmail.length > 254 || !isValidContactEmail(customerEmail))) {
    throw Object.assign(new Error("Enter a valid customer email address."), { statusCode: 400 });
  }
  if (body.notifyByEmail === true && !customerEmail) {
    throw Object.assign(new Error("Enter a customer email address to send booking updates."), { statusCode: 400 });
  }
  return {
    customerName, customerEmail: customerEmail || null,
    customerPhone: normalizePhilippineMobileNumber(contact.phone),
    customerUserId: contact.userId, notifyByEmail: body.notifyByEmail === true
  };
}

async function createVendorGuestBooking({ tenant, location, user, body, operationKey }) {
  const v4 = require('./bookingSelectionServiceV4');
  const isV4 = body.selectionContractVersion === 4;
  if (isV4) v4.assertEnabled();
  else if (body.selectionContractVersion !== undefined || body.serviceSelections !== undefined) {
    throw Object.assign(new Error('Choose a supported booking selection version.'), { statusCode: 400 });
  }
  const serviceSlug = vendorServiceRepository.normalizeServiceSlug(body.serviceSlug);
  const scheduledStartAt = normalizeDateTime(body.scheduledStartAt);
  const notes = String(body.notes || '').trim();
  if (!serviceSlug || !scheduledStartAt) {
    throw Object.assign(new Error('Service and appointment time are required.'), { statusCode: 400 });
  }
  const items = normalizeBookingBundleItems(body, serviceSlug);
  if (items[0]?.serviceSlug !== serviceSlug) {
    throw Object.assign(new Error('The selected service must be the first item in the booking bundle.'), { statusCode: 400 });
  }
  const executionMode = normalizeExecutionMode(body.executionMode);
  const scope = { tenantId: String(tenant._id), locationId: String(location._id) };
  const hash = v4.commandHash('vendor-guest-create', { ...body, requestKey: undefined });
  let lockedTenant;
  let lockedLocation;
  const booking = await resourceLedger.withScopeTransaction({
    pool: db.pool, ...scope, actorUserId: String(user._id),
    authorize: async (client, currentScope) => {
      const result = await client.query(`SELECT u.roles,m.role FROM users u
        JOIN tenant_memberships m ON m.user_id=u.id AND m.tenant_id=$2 AND m.is_active=TRUE
        WHERE u.id=$1 AND u.deletion_requested_at IS NULL AND u.platform_access_suspended_at IS NULL`,
      [currentScope.actorUserId, currentScope.tenantId]);
      const actor = result.rows[0];
      if (!actor) return false;
      const currentUser = { roles: actor.roles, tenantMemberships: [{ tenantId: currentScope.tenantId, role: actor.role, isActive: true }] };
      if (!permissions.userHasPermission(currentUser, 'tenant.booking.manage', { tenantId: currentScope.tenantId })) return false;
      lockedTenant = await tenantRepository.findTenantBySlug(tenant.slug, { activeOnly: true, client });
      lockedLocation = await storeLocationRepository.findLocationByTenantAndSlug(currentScope.tenantId, location.slug, { client });
      return Boolean(lockedTenant && String(lockedTenant._id) === currentScope.tenantId && lockedLocation?.isActive
        && String(lockedLocation._id) === currentScope.locationId && String(lockedLocation.tenantId) === currentScope.tenantId);
    }
  }, async (client, ledger) => {
    const replay = await v4.readReceipt(client, scope, String(user._id), operationKey, hash);
    if (replay) return { ...replay.booking, _manualReplay: true };
    if (scheduledStartAt.getTime() <= Date.now()) {
      throw Object.assign(new Error('scheduledStartAt must be a future date and time.'), { statusCode: 400 });
    }
    const customer = await resolveVendorBookingCustomer(client, tenant._id, body);
    assertPublicTextFieldsAllowed({ 'Customer name': customer.customerName, 'Booking notes': notes });
    await maintenance.assertNewIntake({ client });
    await entitlementAdmissionService.admit({ tenantId: tenant._id, featureKey: 'booking', client, lockPolicy: true });
    const { selection, quote, plan, paymentRequired } = await prepareVendorGuestPlan({ client, scope, tenant: lockedTenant,
      location: lockedLocation, items, isV4, body, executionMode, scheduledStartAt, v4 });
    const created = await bookingRepository.createBooking({
      tenantId: tenant._id, locationId: location._id, serviceId: plan.items[0].service._id,
      ...customer, bookingQuantity: plan.items[0].bookingQuantity,
      executionMode, scheduledStartAt: scheduledStartAt.toISOString(), scheduledEndAt: plan.scheduledEndAt.toISOString(),
      notes, notifyBySms: false, contactVerifiedAt: null, contactVerificationChannel: null,
      ...(paymentRequired ? { pendingExpiresAt: getPendingBookingExpiration() } : {}),
      bundleItems: isV4 ? applyQuotedBundlePrices(snapshotBookingBundleItems(plan), quote) : snapshotVendorGuestLegacyItems(plan)
    }, { client });
    await allowanceService.consumeAllowance({ tenantId: tenant._id, resourceKey: 'serviceBookings', units: 1,
      operationKey: `service-booking:${created._id}:created`, subjectType: 'service_booking', subjectId: created._id,
      actorUserId: user._id, reason: 'Service Booking created' }, { client });
    if (isV4) {
      selection.priceQuote = quote;
      await v4.persist(client, created, selection, String(user._id));
      created.selectionContractVersion = 4;
      created.selectionRevision = '1';
      created.serviceManualPaymentRequired = paymentRequired;
      if (!paymentRequired) await v4.confirm(client, created);
    } else await bookingResourceReservationService.reserveCreatedBooking({ client, ledger, booking: created });
    const saved = await bookingRepository.updateBooking(created._id,
      paymentRequired ? { paymentStatus: 'pending' } : { status: 'confirmed' },
      { client, requireUnarrived: true });
    await bookingResourceReservationService.assertBookingReservationCurrent({ client, booking: saved });
    await advanceBookingScope(client, saved);
    if (saved.customerEmail) await vendorBookingEmail.enqueue(saved, { client });
    await v4.writeReceipt(client, scope, String(user._id), operationKey, hash, { booking: saved });
    return saved;
  });
  if (booking._manualReplay) { delete booking._manualReplay; return booking; }
  await publishBookingSnapshot(lockedTenant, lockedLocation);
  return booking;
}

async function createCustomerBooking({ user, body }) {
  // A stored paid booking-alert checkout may predate maintenance. A supplied
  // ID alone grants nothing: verify its OTP binding and paid state below and
  // re-read it under lock in the booking transaction.
  const isV4=body.selectionContractVersion===4;
  const v4=require('./bookingSelectionServiceV4');
  if(isV4)v4.assertEnabled();
  else if(body.selectionContractVersion!==undefined||body.serviceSelections!==undefined)throw Object.assign(new Error('Choose a supported booking selection version.'),{statusCode:400});
  if (!isV4 && !String(body.smsAlertFeePaymentId || '').trim()) await maintenance.assertNewIntake();
  const tenantSlug = String(body.tenantSlug || "").trim().toLowerCase();
  const locationSlug = String(body.locationSlug || "").trim().toLowerCase();
  const serviceSlug = vendorServiceRepository.normalizeServiceSlug(body.serviceSlug);
  const scheduledStartAt = normalizeDateTime(body.scheduledStartAt);
  const customerEmail = String(body.customerEmail || user.email || "").trim().toLowerCase();
  const customerPhone = normalizePhilippineMobileNumber(body.customerPhone || user.phone);
  const bookingVerificationToken = String(body.bookingVerificationToken || "").trim();

  if (!tenantSlug || !locationSlug || !serviceSlug) {
    const error = new Error("tenantSlug, locationSlug, and serviceSlug are required.");
    error.statusCode = 400;
    throw error;
  }

  if (!scheduledStartAt || (!isV4 && scheduledStartAt.getTime() <= Date.now())) {
    const error = new Error("scheduledStartAt must be a future date and time.");
    error.statusCode = 400;
    throw error;
  }

  const tenant = await tenantRepository.findTenantBySlug(tenantSlug, { activeOnly: true });
  if (!tenant || !tenant.publicProfileEnabled || tenant.vendorApprovalStatus !== "approved") {
    const error = new Error("Vendor not found.");
    error.statusCode = 404;
    throw error;
  }

  const location = await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, locationSlug);
  if (!location || !location.isActive) {
    const error = new Error("Location not found.");
    error.statusCode = 404;
    throw error;
  }

  const v4Scope={tenantId:String(tenant._id),locationId:String(location._id)};

  const v4Hash=isV4?v4.commandHash('create',body):null;
  if(isV4){
    const actor=await db.pool.query('SELECT id FROM users WHERE id=$1 AND deletion_requested_at IS NULL AND platform_access_suspended_at IS NULL',[user._id]);
    if(actor.rows.length!==1)throw Object.assign(new Error('Booking access is unavailable.'),{statusCode:403});
    const replay=await v4.readReceipt(db.pool,v4Scope,String(user._id),body.requestKey,v4Hash);
    if(replay)return replay.booking;
    await v4.assertReady(db.pool,v4Scope);
    // An exact completed command remains replayable after its original start.
    // Only fresh resource bookings must still have a future scheduled time.
    if(scheduledStartAt.getTime()<=Date.now()) {
      const error=new Error("scheduledStartAt must be a future date and time.");
      error.statusCode=400;
      throw error;
    }
  }
  const service = await vendorServiceRepository.findServiceByTenantAndSlug(tenant._id, serviceSlug);
  if (!service || !service.isActive) {
    const error = new Error("Service not found.");
    error.statusCode = 404;
    throw error;
  }
  const locationService = await getLocationServiceForBooking(tenant._id, location._id, service);
  if (!locationService || !locationService.isActive) {
    const error = new Error("Service not available at this location.");
    error.statusCode = 404;
    throw error;
  }
  const requestedBundleItems = normalizeBookingBundleItems(body, serviceSlug);
  if(!isV4)await require('./resourceBookingPriceAdmission').assertLegacyAllowed(db.pool,v4Scope,requestedBundleItems.map(item=>item.serviceSlug));
  if(!isV4&&v4.enabled()){
    const state=await v4.readiness(db.pool,v4Scope);
    if(requestedBundleItems.some(item=>state.rows?.some(row=>row.slug===item.serviceSlug)))
      throw Object.assign(new Error('Choose resources and duration in the resource booking form for this service.'),{statusCode:409,code:'BOOKING_RESOURCE_SELECTION_REQUIRED'});
  }

  if (requestedBundleItems[0]?.serviceSlug !== serviceSlug) {
    const error = new Error("The selected service must be the first item in the booking bundle.");
    error.statusCode = 400;
    throw error;
  }
  const executionMode = normalizeExecutionMode(body.executionMode);
  normalizeServiceBookingQuantity(service, body.bookingQuantity);
  await expirePendingBookingsForTenant(tenant._id);

  if (!bookingVerificationToken) {
    const error = new Error("Booking verification is required before submitting this request.");
    error.statusCode = 400;
    throw error;
  }

  const verifiedBooking = await bookingOtpService.getVerifiedBookingPayload({
    tenant,
    token: bookingVerificationToken
  });
  assertVerifiedPayloadMatchesRequest(verifiedBooking.payload, body);

  const verifiedCustomerName = String(body.customerName || verifiedBooking.payload.customerName || user.name || "").trim();
  if (!verifiedCustomerName) {
    const error = new Error("customerName is required.");
    error.statusCode = 400;
    throw error;
  }
  const notes = String(verifiedBooking.payload.notes || body.notes || "").trim();
  assertPublicTextFieldsAllowed({ "Customer name": verifiedCustomerName, "Booking notes": notes });

  const verifiedCustomerEmail = verifiedBooking.payload.customerEmail || customerEmail;
  const verifiedCustomerPhone = verifiedBooking.payload.customerPhone || customerPhone;
  const notifyBySms = Boolean(verifiedBooking.payload.notifyBySms);

  const initialSelectionCapture=isV4?await v4.capturePlan(db.pool,v4Scope,body):null;
  const initialPriceQuote=isV4?await v4.quote(db.pool,v4Scope,body):null;
  if(initialSelectionCapture?.paymentRequired)assertManualPaymentDestinationAvailable({service:{manualPaymentRequired:true},location});
  const initialComposed=await loadComposedBookingPlan({tenant,location,items:requestedBundleItems,executionMode,resourceSelectionV4:isV4});
  const composedPlan = materializeComposedPlanAt({
    plan: initialSelectionCapture ? applySelectionDurations(initialComposed,initialSelectionCapture) : initialComposed,
    scheduledStartAt
  });
  const bookingQuantity = composedPlan.items[0].bookingQuantity;
  const scheduledEndAt = composedPlan.scheduledEndAt;
  const availability = await vendorAvailabilityRepository.listAvailabilityByLocation(
    tenant._id,
    location._id
  );
  const availabilityResult = isV4 ? {available:true} : await evaluateComposedPlanAvailability({
    tenant, location, availability, plan: composedPlan
  });
  if (!availabilityResult.available) {
    const error = new Error(
      availabilityResult.reason === "capacity_full"
        ? "This slot is no longer available. Please choose another time."
        : availabilityResult.message || "The selected time is outside the vendor's availability."
    );
    error.statusCode = 409;
    throw error;
  }
  const bookingBundleItems = applyQuotedBundlePrices(snapshotBookingBundleItems(composedPlan),initialPriceQuote);

  const smsFee = await bookingSmsAlertPaymentService.getBookingSmsFeeForTenant(tenant._id);
  let paidAdmission = false;
  const smsAlertFeePaymentId = String(body.smsAlertFeePaymentId || '').trim() || null;
  if (smsAlertFeePaymentId || bookingSmsAlertPaymentService.shouldChargeBookingSmsFee(smsFee, { notifyBySms })) {
    const payment = await bookingSmsAlertPaymentService.assertPaidBookingSmsPayment({
      tenant,
      paymentId: smsAlertFeePaymentId,
      bookingOtpId: verifiedBooking.otpId
    });
    paidAdmission = payment?.status === 'paid';
  }
  if (!paidAdmission) await maintenance.assertNewIntake();

  let lockedTenant;
  let lockedLocation;
  const booking = await resourceLedger.withScopeTransaction({
    pool: db.pool,
    tenantId: String(tenant._id),
    locationId: String(location._id),
    actorUserId: String(user._id),
    authorize: async (client, scope) => {
      const actor = await client.query("SELECT id FROM users WHERE id=$1 AND deletion_requested_at IS NULL", [scope.actorUserId]);
      if (!actor.rows.length) return false;
      lockedTenant = await tenantRepository.findTenantBySlug(tenant.slug, { activeOnly: true, client });
      lockedLocation = await storeLocationRepository.findLocationByTenantAndSlug(scope.tenantId, location.slug, { client });
      if (!lockedTenant || String(lockedTenant._id) !== scope.tenantId || !lockedTenant.publicProfileEnabled
        || lockedTenant.vendorApprovalStatus !== "approved" || !lockedLocation?.isActive
        || String(lockedLocation._id) !== scope.locationId || String(lockedLocation.tenantId) !== scope.tenantId) return false;
      return true;
    }
  }, async (client, ledger) => {
    if(isV4){const replay=await v4.readReceipt(client,v4Scope,String(user._id),body.requestKey,v4Hash);if(replay)return{...replay.booking,_v4Replay:true};}
    const lockedVerification=await bookingOtpService.getVerifiedBookingPayload({tenant:lockedTenant,token:bookingVerificationToken,client});
    assertVerifiedPayloadMatchesRequest(lockedVerification.payload,body);
    if(lockedVerification.otpId!==verifiedBooking.otpId)throw Object.assign(new Error('Please verify this booking again.'),{statusCode:409});
    await entitlementAdmissionService.admit({tenantId:tenant._id,featureKey:'booking',client,lockPolicy:true});
    if(!isV4)await require('./resourceBookingPriceAdmission').assertLegacyAllowed(client,v4Scope,requestedBundleItems.map(item=>item.serviceSlug));
    if(!isV4&&v4.enabled()){
      const lockedReadiness=await v4.readiness(client,v4Scope);
      if(requestedBundleItems.some(item=>lockedReadiness.rows?.some(row=>row.slug===item.serviceSlug)))
        throw Object.assign(new Error('Choose resources and duration in the resource booking form for this service.'),{statusCode:409,code:'BOOKING_RESOURCE_SELECTION_REQUIRED'});
    }
    const lockedSelectionCapture=isV4?await v4.capturePlan(client,v4Scope,body):null;
    const lockedPriceQuote=isV4?await v4.quote(client,v4Scope,body):null;
    if(isV4&&(!lockedVerification.payload.serverPriceQuote||v4.commandHash('quote',lockedPriceQuote)!==v4.commandHash('quote',lockedVerification.payload.serverPriceQuote)))
      throw Object.assign(new Error('The service price changed. Review your booking and verify again.'),{statusCode:409,code:'BOOKING_PRICE_CHANGED'});
    if(isV4&&v4.commandHash('quote',lockedPriceQuote)!==v4.commandHash('quote',initialPriceQuote))
      throw Object.assign(new Error('The service price changed. Review your booking.'),{statusCode:409,code:'BOOKING_PRICE_CHANGED'});
    const lockedComposed=await loadComposedBookingPlan({tenant:lockedTenant,location:lockedLocation,items:requestedBundleItems,executionMode,client,resourceSelectionV4:isV4});
    const lockedPlan = materializeComposedPlanAt({plan:lockedSelectionCapture?applySelectionDurations(lockedComposed,lockedSelectionCapture):lockedComposed,scheduledStartAt});
    const lockedItems = applyQuotedBundlePrices(snapshotBookingBundleItems(lockedPlan),lockedPriceQuote);
    if (JSON.stringify(lockedItems) !== JSON.stringify(bookingBundleItems)
      || lockedPlan.items.some((item, index) => Boolean(item.service.manualPaymentRequired) !== Boolean(composedPlan.items[index].service.manualPaymentRequired))) {
      const error = new Error("The selected services changed. Refresh the booking and choose your slot again.");
      error.statusCode = 409;
      throw error;
    }
    if (scheduledStartAt.getTime() <= Date.now()) {
      const error = new Error("scheduledStartAt must be a future date and time.");
      error.statusCode = 400;
      throw error;
    }
    const lockedAvailability = await vendorAvailabilityRepository.listAvailabilityByLocation(lockedTenant._id, lockedLocation._id, { client });
    const lockedDecision = isV4?{available:true}:await evaluateComposedPlanAvailability({ tenant: lockedTenant, location: lockedLocation,
      availability: lockedAvailability, plan: lockedPlan, client });
    if (!lockedDecision.available) {
      const error = new Error(lockedDecision.reason === "capacity_full"
        ? "This slot is no longer available. Please choose another time."
        : lockedDecision.message || "The selected time is outside the vendor's availability.");
      error.statusCode = 409;
      throw error;
    }
    if (paidAdmission) {
      await bookingSmsAlertPaymentService.assertPaidBookingSmsPayment({ tenant, paymentId: smsAlertFeePaymentId,
        bookingOtpId: verifiedBooking.otpId }, { client, forShare: true });
    } else {
      await maintenance.assertNewIntake({ client });
    }
    const createdBooking = await bookingRepository.createBooking({
      tenantId: tenant._id,
      locationId: location._id,
      serviceId: service._id,
      customerUserId: user._id,
      customerName: verifiedCustomerName,
      customerEmail: verifiedCustomerEmail,
      customerPhone: verifiedCustomerPhone,
      bookingQuantity,
      executionMode,
      scheduledStartAt: scheduledStartAt.toISOString(),
      scheduledEndAt: scheduledEndAt.toISOString(),
      notes,
      paymentReference: String(body.paymentReference || "").trim(),
      pendingExpiresAt: getPendingBookingExpiration(),
      notifyByEmail: Boolean(verifiedCustomerEmail),
      notifyBySms,
      smsAlertFeePaymentId,
      contactVerifiedAt: verifiedBooking.contactVerifiedAt,
      contactVerificationChannel: verifiedBooking.contactVerificationChannel,
      organizerCampaignOptIn: false,
      bundleItems: bookingBundleItems
    }, { client });
    await allowanceService.consumeAllowance({
      tenantId: tenant._id,
      resourceKey: "serviceBookings",
      units: 1,
      operationKey: `service-booking:${createdBooking._id}:created`,
      subjectType: "service_booking",
      subjectId: createdBooking._id,
      actorUserId: user._id,
      reason: "Service Booking created"
    }, { client });
    if(isV4){lockedSelectionCapture.priceQuote=lockedPriceQuote;await v4.persist(client,createdBooking,lockedSelectionCapture,String(user._id));createdBooking.selectionContractVersion=4;createdBooking.selectionRevision='1';createdBooking.serviceManualPaymentRequired=Boolean(lockedSelectionCapture.paymentRequired);}
    else await bookingResourceReservationService.reserveCreatedBooking({ client, ledger, booking: createdBooking });
    await client.query(`UPDATE resource_ledger_scopes SET revision=revision+1
      WHERE tenant_id=$1 AND location_id=$2`, [tenant._id, location._id]);
    await bookingOtpService.consumeBookingVerificationToken(verifiedBooking.otpId,{client});
    if(isV4)await v4.writeReceipt(client,v4Scope,String(user._id),body.requestKey,v4Hash,{booking:createdBooking});
    return createdBooking;
  });

  if(booking._v4Replay){delete booking._v4Replay;return booking;}
  await sendBookingSubmittedNotification({ tenant, booking });
  await publishBookingSnapshot(tenant, location);
  if (tenant.notificationSettings?.bookingIntake !== false) {
    pushNotificationService.notifyVendorBookingIntake({ tenant, booking }).catch((error) => {
      console.warn("[web-push-booking-intake-skipped]", error.message);
    });
  }

  return booking;
}

async function getCustomerOwnedBooking({ user, bookingId }) {
  await expirePendingBookingsForCustomer(user._id);
  const booking = await bookingRepository.findBookingById(bookingId);
  if (!booking || String(booking.customerUserId) !== String(user._id)) {
    const error = new Error("Booking not found.");
    error.statusCode = 404;
    throw error;
  }

  return booking;
}

function assertBookingCanAcceptPaymentProof(booking) {
  if (booking.bookingPaymentSource === "group_funded" || booking.groupFundedBookingId) {
    const error = new Error("Group-funded bookings do not accept manual payment proof.");
    error.statusCode = 409;
    throw error;
  }

  if (!booking.serviceManualPaymentRequired) {
    const error = new Error("This booking does not have an active manual payment QR.");
    error.statusCode = 409;
    throw error;
  }

  if (booking.checkedInAt || booking.queueTicketId) {
    const error = new Error("This booking has already been checked in and can no longer accept payment proof.");
    error.statusCode = 409;
    throw error;
  }

  if (!["pending", "confirmed", "rescheduled"].includes(booking.status)) {
    const error = new Error("This booking can no longer accept payment proof.");
    error.statusCode = 409;
    throw error;
  }

  if (booking.paymentProofObjectKey) {
    const error = new Error("Payment proof has already been submitted for this booking.");
    error.statusCode = 409;
    throw error;
  }
}

async function createCustomerPaymentProofUpload({ user, bookingId, body }) {
  const booking = await getCustomerOwnedBooking({ user, bookingId });
  assertBookingCanAcceptPaymentProof(booking);

  return paymentProofStorageService.createUpload({
    booking,
    body
  });
}

async function uploadCustomerPaymentProofDirect({ user, bookingId, body, fileBuffer }) {
  const booking = await getCustomerOwnedBooking({ user, bookingId });
  assertBookingCanAcceptPaymentProof(booking);

  return paymentProofStorageService.uploadBinary({
    booking,
    body,
    fileBuffer
  });
}

async function attachVendorGuestPaymentProof({ tenant, user, bookingId, body, fileBuffer }) {
  const paymentReference = String(body.paymentReference || "").trim();
  if (!paymentReference || paymentReference.length > 200) {
    throw Object.assign(new Error("Enter a payment reference of up to 200 characters."), { statusCode: 400 });
  }
  return withVendorBookingTransaction({ tenant, user, bookingId }, async ({ client, booking }) => {
    if (booking.customerUserId || booking.status !== "pending" || booking.paymentStatus !== "pending") {
      throw Object.assign(new Error("Only guest bookings awaiting advance payment can receive proof here."), { statusCode: 409 });
    }
    assertBookingCanAcceptPaymentProof(booking);
    assertPendingBookingNotExpired(booking);
    await bookingResourceReservationService.assertBookingReservationCurrent({ client, booking });
    const { proof } = await paymentProofStorageService.uploadBinary({ booking, body, fileBuffer, vendorGuest: true });
    assertPendingBookingNotExpired(booking);
    const updated = await bookingRepository.updateBooking(booking._id, {
      paymentReference,
      paymentProofObjectKey: paymentProofStorageService.assertObjectKeyBelongsToBooking(booking, proof.objectKey),
      paymentProofFileName: proof.fileName,
      paymentProofContentType: proof.contentType,
      paymentProofSizeBytes: proof.sizeBytes,
      paymentProofUploadedAt: new Date().toISOString()
    }, { client, requireUnarrived: true });
    await advanceBookingScope(client, updated);
    return updated;
  });
}

async function submitCustomerPaymentProof({ user, bookingId, body }) {
  const paymentReference = String(body.paymentReference || "").trim();
  if (!paymentReference) {
    const error = new Error("paymentReference is required.");
    error.statusCode = 400;
    throw error;
  }

  const contentType = String(body.contentType || "").toLowerCase();
  const sizeBytes = Number(body.sizeBytes || 0);
  paymentProofStorageService.assertUploadMetadata({ contentType, sizeBytes });
  const updated = await withCustomerBookingTransaction({ user, bookingId }, async ({ client, booking }) => {
    assertBookingCanAcceptPaymentProof(booking);
    assertPendingBookingNotExpired(booking);
    const objectKey = paymentProofStorageService.assertObjectKeyBelongsToBooking(
      booking,
      body.objectKey
    );

    const updated = await bookingRepository.updateBooking(booking._id, {
      paymentReference,
      paymentStatus: "pending",
      paymentProofObjectKey: objectKey,
      paymentProofFileName: String(body.fileName || "payment-proof").trim().slice(0, 160),
      paymentProofContentType: contentType,
      paymentProofSizeBytes: sizeBytes,
      paymentProofUploadedAt: new Date().toISOString()
    }, { client, requireUnarrived: true });
    await bookingResourceReservationService.assertBookingReservationCurrent({ client, booking });
    await advanceBookingScope(client, booking);
    return updated;
  });

  const tenant = await tenantRepository.findTenantBySlug(updated.tenantSlug);
  const location = tenant
    ? await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, updated.locationSlug)
    : null;
  if (tenant && location) {
    await publishBookingSnapshot(tenant, location);
    if (tenant.notificationSettings?.paymentProofReview !== false) {
      pushNotificationService.notifyVendorPaymentProofReview({ tenant, booking: updated }).catch((error) => {
        console.warn("[web-push-payment-proof-review-skipped]", error.message);
      });
    }
  }

  return updated;
}

async function createCustomerPaymentProofAccess({ user, bookingId }) {
  const booking = await getCustomerOwnedBooking({ user, bookingId });
  return paymentProofStorageService.createViewAccess({ booking });
}

async function createVendorPaymentProofAccess({ tenant, bookingId }) {
  const booking = await bookingRepository.findBookingById(bookingId);
  if (!booking || String(booking.tenantId) !== String(tenant._id)) {
    const error = new Error("Booking not found.");
    error.statusCode = 404;
    throw error;
  }

  return paymentProofStorageService.createViewAccess({ booking });
}

async function withVendorBookingTransaction({ tenant, location, bookingId, user, permission = "tenant.booking.manage", validateUnarrived = true }, callback) {
  const initial = await bookingRepository.findBookingById(bookingId);
  assertBookingBelongsToTenantLocation(initial, tenant, location);
  return resourceLedger.withScopeTransaction({
    pool: db.pool, tenantId: String(tenant._id), locationId: String(initial.locationId), actorUserId: String(user?._id),
    authorize: async (client, scope) => {
      const result = await client.query(`SELECT u.roles,m.role FROM users u
        JOIN tenant_memberships m ON m.user_id=u.id AND m.tenant_id=$2 AND m.is_active=TRUE
        WHERE u.id=$1 AND u.deletion_requested_at IS NULL AND u.platform_access_suspended_at IS NULL`,
      [scope.actorUserId, scope.tenantId]);
      const actor = result.rows[0];
      if (!actor) return false;
      const currentUser = { roles: actor.roles,
        tenantMemberships: [{ tenantId: scope.tenantId, role: actor.role, isActive: true }] };
      if (!permissions.userHasPermission(currentUser, permission, { tenantId: scope.tenantId })) return false;
      if (permission === "tenant.queue.operate"
        && !permissions.userHasPermission(currentUser, "tenant.booking.manage", { tenantId: scope.tenantId })) {
        return tenantMembershipLocationRepository.userHasLocationAssignment(scope.actorUserId, scope.tenantId, scope.locationId, { client });
      }
      return true;
    }
  }, async (client, ledger) => {
    const current = await bookingRepository.findBookingByIdForUpdate(initial._id, { client });
    assertBookingBelongsToTenantLocation(current, tenant, { _id: initial.locationId });
    if (validateUnarrived) assertCustomerBookingCancellable(current);
    return callback({ client, ledger, booking: current });
  });
}

function assertPendingBookingNotExpired(booking) {
  if (booking.status === "pending" && !booking.paymentProofObjectKey && booking.pendingExpiresAt
    && new Date(booking.pendingExpiresAt).getTime() <= Date.now()) {
    const error = new Error("The pending booking window has expired. Refresh the booking.");
    error.statusCode = 409;
    throw error;
  }
}

async function canSendVendorBookingUpdate(booking) {
  if (!booking.customerEmail || booking.notifyByEmail === false) return false;
  return !booking.customerUserId || Boolean(booking.contactVerifiedAt)
    || vendorBookingCustomers.hasCurrentVerifiedEmail(booking.customerUserId, booking.customerEmail);
}

async function advanceBookingScope(client, booking) {
  await client.query(`UPDATE resource_ledger_scopes SET revision=revision+1
    WHERE tenant_id=$1 AND location_id=$2`, [booking.tenantId, booking.locationId]);
}

async function updateVendorBookingStatus({ tenant, bookingId, status, user, operationKey }) {
  const allowedStatuses = new Set(["confirmed", "canceled"]);
  if (!allowedStatuses.has(status)) {
    const error = new Error("status must be confirmed or canceled.");
    error.statusCode = 400;
    throw error;
  }

  const updated = await withVendorBookingTransaction({ tenant, bookingId, user, validateUnarrived:false }, async ({ client, ledger, booking }) => {
    const v4=require('./bookingSelectionServiceV4'),scope={tenantId:booking.tenantId,locationId:booking.locationId};
    const hash=booking.selectionContractVersion===4?v4.commandHash('status',{bookingId,status}):null;
    if(hash){const replay=await v4.readReceipt(client,scope,String(user._id),operationKey,hash);if(replay)return replay.booking;}
    if(status==='canceled'&&booking.selectionContractVersion===4&&booking.queueTicketId)booking=await v4.detachUnstartedForStaffResolution(client,ledger,booking,'staff_cancelled_booking');
    assertCustomerBookingCancellable(booking);
    if (status === "confirmed") assertPendingBookingNotExpired(booking);
    if (status === "confirmed" && booking.paymentStatus === "pending") {
      const error = new Error("Payment evidence must be verified before this booking can be confirmed.");
      error.statusCode = 409;
      throw error;
    }
    if(status==='confirmed'&&booking.selectionContractVersion===4)await v4.confirm(client,booking);
    const result = await bookingRepository.updateBooking(booking._id, { status }, { client, requireUnarrived: true });
    if (status === "canceled") {
      await bookingResourceReservationService.cancelBookingReservations({ client, ledger, booking });
    } else {
      await bookingResourceReservationService.assertBookingReservationCurrent({ client, booking });
    }
    await advanceBookingScope(client, booking);
    if(hash)await v4.writeReceipt(client,scope,String(user._id),operationKey,hash,{booking:result});
    return result;
  });
  pushNotificationService.notifyCustomerBookingUpdate({
    booking: updated,
    action: status
  }).catch((error) => {
    console.warn("[web-push-customer-booking-status-skipped]", error.message);
  });

  return updated;
}

function assertVendorCanReviewBookingPayment(booking, tenant) {
  if (!booking || String(booking.tenantId) !== String(tenant._id)) {
    const error = new Error("Booking not found.");
    error.statusCode = 404;
    throw error;
  }

  if (booking.queueTicketId || booking.checkedInAt) {
    const error = new Error("Checked-in bookings must be managed from the live queue.");
    error.statusCode = 409;
    throw error;
  }

  if (booking.status !== "pending") {
    const error = new Error("Only pending bookings can have payment evidence reviewed.");
    error.statusCode = 409;
    throw error;
  }

  if (!booking.paymentProofObjectKey) {
    const error = new Error("Payment proof has not been submitted for this booking.");
    error.statusCode = 409;
    throw error;
  }
}

async function verifyVendorBookingPayment({ tenant, bookingId, user }) {
  const updated = await withVendorBookingTransaction({ tenant, bookingId, user }, async ({ client, booking }) => {
    assertVendorCanReviewBookingPayment(booking, tenant);

    if (booking.paymentStatus === "paid" || booking.paymentVerifiedAt) {
      const error = new Error("Payment evidence has already been verified.");
      error.statusCode = 409;
      throw error;
    }

    if (booking.paymentStatus !== "pending") {
      const error = new Error("Only pending payment evidence can be verified.");
      error.statusCode = 409;
      throw error;
    }

    const updated = await bookingRepository.updateBooking(booking._id, {
      paymentStatus: "paid",
      paymentVerifiedAt: new Date().toISOString(),
      paymentVerifiedByUserId: user?._id || null,
      paymentRejectedAt: null,
      paymentRejectedByUserId: null,
      paymentRejectionReason: ""
    }, { client, requireUnarrived: true });
    await bookingResourceReservationService.assertBookingReservationCurrent({ client, booking });
    await advanceBookingScope(client, booking);
    return updated;
  });

  pushNotificationService.notifyCustomerBookingUpdate({
    booking: updated,
    action: "payment_verified"
  }).catch((error) => {
    console.warn("[web-push-customer-payment-verified-skipped]", error.message);
  });

  return updated;
}

async function rejectVendorBookingPayment({ tenant, bookingId, user, reason }) {
  const paymentRejectionReason = String(reason || "").trim();
  if (!paymentRejectionReason) {
    const error = new Error("A customer-visible rejection reason is required.");
    error.statusCode = 400;
    throw error;
  }

  const updated = await withVendorBookingTransaction({ tenant, bookingId, user }, async ({ client, ledger, booking }) => {
    assertVendorCanReviewBookingPayment(booking, tenant);

    if (booking.paymentRejectedAt || booking.paymentStatus === "failed") {
      const error = new Error("Payment evidence has already been rejected.");
      error.statusCode = 409;
      throw error;
    }

    if (booking.paymentStatus !== "pending" || booking.paymentVerifiedAt) {
      const error = new Error("Only pending payment evidence can be rejected.");
      error.statusCode = 409;
      throw error;
    }
    const updated = await bookingRepository.updateBooking(booking._id, {
      status: "canceled",
      paymentStatus: "failed",
      paymentRejectedAt: new Date().toISOString(),
      paymentRejectedByUserId: user?._id || null,
      paymentRejectionReason
    }, { client, requireUnarrived: true });
    await bookingResourceReservationService.cancelBookingReservations({ client, ledger, booking });
    await advanceBookingScope(client, booking);
    return updated;
  });

  const message = `${updated.tenantName}: Payment evidence for booking ${updated.reference} was rejected. ${paymentRejectionReason}`;
  if (await canSendVendorBookingUpdate(updated)) {
    await notificationService.sendEmail({
      to: updated.customerEmail,
      ...bookingEmail(updated, { subject: `${updated.tenantName}: booking payment rejected`, message }),
      tenantId: updated.tenantId,
      purpose: "booking_payment_rejected",
      metadata: { bookingId: updated._id, reference: updated.reference }
    });
  }
  if (updated.notifyBySms && updated.customerPhone) {
    await notificationService.sendSms({
      to: updated.customerPhone,
      body: message
    });
  }
  pushNotificationService.notifyCustomerBookingUpdate({
    booking: updated,
    action: "payment_rejected"
  }).catch((error) => {
    console.warn("[web-push-customer-payment-rejected-skipped]", error.message);
  });

  return updated;
}

async function withCustomerBookingTransaction({ user, bookingId, validateUnarrived = true }, callback) {
  const booking = await bookingRepository.findBookingById(bookingId);
  if (!booking || String(booking.customerUserId) !== String(user._id)) {
    const error = new Error("Booking not found.");
    error.statusCode = 404;
    throw error;
  }

  if (validateUnarrived) assertCustomerBookingCancellable(booking);

  return resourceLedger.withScopeTransaction({
    pool: db.pool,
    tenantId: String(booking.tenantId),
    locationId: String(booking.locationId),
    actorUserId: String(user._id),
    authorize: async (client, scope) => {
      const actor = await client.query("SELECT id FROM users WHERE id=$1 AND deletion_requested_at IS NULL AND platform_access_suspended_at IS NULL", [scope.actorUserId]);
      return actor.rows.length === 1;
    }
  }, async (client, ledger) => {
    const current = await bookingRepository.findBookingByIdForUpdate(booking._id, { client });
    if (!current || String(current.customerUserId) !== String(user._id)
      || String(current.tenantId) !== String(booking.tenantId) || String(current.locationId) !== String(booking.locationId)) {
      const error = new Error("Booking not found.");
      error.statusCode = 404;
      throw error;
    }
    return callback({ client, ledger, booking: current });
  });
}

async function cancelCustomerBooking({ user, bookingId, reason }) {
  const updated = await withCustomerBookingTransaction({ user, bookingId }, async ({ client, ledger, booking: current }) => {
    assertCustomerBookingCancellable(current);
    const result = await bookingRepository.updateBooking(current._id, {
      status: "canceled",
      notes: String(reason || "").trim() || current.notes || ""
    }, { client, requireUnarrived: true });
    await bookingResourceReservationService.cancelBookingReservations({ client, ledger, booking: current });
    await client.query(`UPDATE resource_ledger_scopes SET revision=revision+1
      WHERE tenant_id=$1 AND location_id=$2`, [current.tenantId, current.locationId]);
    return result;
  });

  await notifyCustomerBookingCancellation(updated);
  return updated;
}

function assertCustomerBookingCancellable(booking) {
  if (booking.checkedInAt || booking.queueTicketId) {
    const error = new Error("This booking has already been checked in and can no longer be cancelled here.");
    error.statusCode = 409;
    throw error;
  }

  if (!["pending", "confirmed", "rescheduled"].includes(booking.status)) {
    const error = new Error("This booking can no longer be cancelled.");
    error.statusCode = 409;
    throw error;
  }
}

async function notifyCustomerBookingCancellation(updated) {
  const message = `${updated.tenantName}: Your booking request ${updated.reference} was cancelled.`;
  if (await canSendVendorBookingUpdate(updated)) {
    await notificationService.sendEmail({
      to: updated.customerEmail,
      ...bookingEmail(updated, { subject: `${updated.tenantName}: booking cancelled`, message }),
      tenantId: updated.tenantId,
      purpose: "booking_cancelled",
      metadata: { bookingId: updated._id, reference: updated.reference }
    });
  }
  if (updated.notifyBySms && updated.customerPhone) {
    await notificationService.sendSms({
      to: updated.customerPhone,
      body: message
    });
  }
  pushNotificationService.notifyCustomerBookingUpdate({
    booking: updated,
    action: "canceled"
  }).catch((error) => {
    console.warn("[web-push-customer-booking-cancel-skipped]", error.message);
  });
  const tenant = tenantRepository.findTenantBySlug
    ? await tenantRepository.findTenantBySlug(updated.tenantSlug)
    : null;
  const location = tenant && storeLocationRepository.findLocationByTenantAndSlug
    ? await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, updated.locationSlug)
    : null;
  if (tenant && location) {
    await publishBookingSnapshot(tenant, location);
  }
}

async function rescheduleVendorBooking({ tenant, bookingId, user, scheduledStartAt: scheduledStartAtValue, operationKey }) {
  const scheduledStartAt = normalizeDateTime(scheduledStartAtValue);
  if (!scheduledStartAt || scheduledStartAt.getTime() <= Date.now()) {
    const error = new Error("scheduledStartAt must be a future date and time.");
    error.statusCode = 400;
    throw error;
  }
  const updated = await withVendorBookingTransaction({ tenant, bookingId, user, validateUnarrived:false }, async ({ client, ledger, booking }) => {
    if (booking.status === "pending" && booking.paymentStatus === "pending" && !booking.contactVerifiedAt) {
      throw Object.assign(new Error("Verify the advance payment before rescheduling this booking."), { statusCode: 409 });
    }
    if(booking.selectionContractVersion===4){
      const v4=require('./bookingSelectionServiceV4'),scope={tenantId:booking.tenantId,locationId:booking.locationId},hash=v4.commandHash('reschedule',{bookingId,scheduledStartAt:scheduledStartAt.toISOString()});
      const replay=await v4.readReceipt(client,scope,String(user._id),operationKey,hash);if(replay)return replay.booking;
      if(booking.queueTicketId)booking=await v4.detachUnstartedForStaffResolution(client,ledger,booking,'staff_rescheduled_booking');
      assertCustomerBookingCancellable(booking);assertPendingBookingNotExpired(booking);
      const result=await v4.reschedule(client,booking,scheduledStartAt.toISOString(),String(user._id));
      await advanceBookingScope(client,booking);await v4.writeReceipt(client,scope,String(user._id),operationKey,hash,{booking:result});return result;
    }
    assertCustomerBookingCancellable(booking);assertPendingBookingNotExpired(booking);
    const location = await storeLocationRepository.findLocationByTenantAndSlug(tenant._id, booking.locationSlug, { client });
    if (!location || String(location._id) !== String(booking.locationId) || String(location.tenantId) !== String(tenant._id)) {
      const error = new Error("Booking location is no longer available.");
      error.statusCode = 409;
      throw error;
    }
    const frozenItems = booking.bundleItems || [];
    const selectedPlan = await loadComposedBookingPlan({ tenant, location, items: selectedBookingItems(booking),
      executionMode: booking.executionMode || "parallel", client, existingBooking: booking });
    const plan = materializeComposedPlanAt({ plan: selectedPlan, scheduledStartAt });
    const availability = await vendorAvailabilityRepository.listAvailabilityByLocation(tenant._id, location._id, { client });
    const decision = await evaluateComposedPlanAvailability({ tenant, location, availability, plan, excludeBookingId: booking._id, client });
    if (!decision.available || scheduledStartAt.getTime() <= Date.now()) {
      const error = new Error("This slot is no longer available. Please choose another time.");
      error.statusCode = 409;
      throw error;
    }
    const replacement = await bookingResourceReservationService.prepareBookingReservationReplacement({ client, booking });
    if (frozenItems.length) await bookingRepository.updateBookingBundleItemIntervals(booking._id, {
      tenantId: booking.tenantId, locationId: booking.locationId,
      items: plan.items.map((item, index) => ({ id: frozenItems[index].id,
        startsAt: item.scheduledStartAt.toISOString(), endsAt: item.scheduledEndAt.toISOString() }))
    }, { client });
    const result = await bookingRepository.updateBooking(booking._id, {
      scheduledStartAt: plan.scheduledStartAt.toISOString(), scheduledEndAt: plan.scheduledEndAt.toISOString(),
      status: "rescheduled", queueTicketId: null, checkedInAt: null, checkedInByUserId: null
    }, { client, requireUnarrived: true });
    await bookingResourceReservationService.replaceBookingReservation({ ledger, booking, replacement });
    await advanceBookingScope(client, booking);
    return result;
  });
  pushNotificationService.notifyCustomerBookingUpdate({ booking: updated, action: "rescheduled" }).catch((error) => {
    console.warn("[web-push-customer-booking-reschedule-skipped]", error.message);
  });
  return updated;
}

async function checkInCustomerBooking({ bookingId, user }) {
  const booking = await bookingRepository.findBookingById(bookingId);
  if (!booking || !user?._id || String(booking.customerUserId) !== String(user._id)) {
    const error = new Error("Booking not found.");
    error.statusCode = 404;
    throw error;
  }
  const tenant = await tenantRepository.findTenantById(booking.tenantId);
  const location = await storeLocationRepository.findLocationById(booking.locationId);
  if (!tenant?.isActive || !location?.isActive || String(location.tenantId) !== String(tenant._id)) {
    const error = new Error("This booking location is not available for customer arrival. Contact the vendor.");
    error.statusCode = 409;
    throw error;
  }
  return checkInBooking({ tenant, location, bookingId, user, customerArrival: true });
}

async function checkInVendorBooking(options) {
  return checkInBooking({ ...options, customerArrival: false });
}

async function checkInBooking({ tenant, location, bookingId, user, overrideWindow, overrideReason, customerArrival = false }) {
  const queueService = getQueueService();
  const checkIn = async ({ client, booking }) => {
    assertBookingBelongsToTenantLocation(booking, tenant, location);
    const currentTenant = await tenantRepository.findTenantById(booking.tenantId, { client });
    const currentLocation = await storeLocationRepository.findLocationById(booking.locationId, { client });
    if (!currentTenant || currentTenant.isActive === false || !currentLocation?.isActive
      || String(currentTenant._id) !== String(booking.tenantId) || String(currentLocation._id) !== String(booking.locationId)
      || String(currentLocation.tenantId) !== String(booking.tenantId)) {
      const error = new Error("This booking location is no longer available for check-in."); error.statusCode = 409; throw error;
    }
    tenant = currentTenant;
    location = currentLocation;
    require('./bookingSelectionServiceV4').assertPaymentVerified(booking);
    if (customerArrival) {
      // Recheck ownership under the same lock used by staff check-in.
      if (!user?._id || String(booking.customerUserId) !== String(user._id)) {
        const error = new Error("Booking not found.");
        error.statusCode = 404;
        throw error;
      }
      if (booking.queueTicketId) {
        // A retry or concurrent staff check-in returns the existing ticket.
        return { booking, ticket: {
          _id: booking.queueTicketId,
          ticketNumber: booking.queueTicketNumber,
          lookupCode: booking.queueTicketLookupCode,
          status: booking.queueTicketStatus
        }, alreadyCheckedIn: true };
      }
      if (!currentLocation?.isActive || currentLocation.customerSelfCheckInEnabled !== true) {
        const error = new Error("This branch requires staff check-in. Ask the vendor to confirm your arrival.");
        error.statusCode = 409;
        throw error;
      }
      if (booking.serviceManualPaymentRequired && booking.paymentStatus !== "paid" && !booking.paymentVerifiedAt) {
        const error = new Error("Your payment must be verified before customer check-in. Contact the vendor.");
        error.statusCode = 409;
        throw error;
      }
    }

    if (!["confirmed", "rescheduled"].includes(booking.status)) {
      const error = new Error("Only confirmed or rescheduled bookings can be checked in.");
      error.statusCode = 409;
      throw error;
    }

    if (booking.selectionContractVersion===4 && booking.queueTicketId) {
      return{booking,ticket:{_id:booking.queueTicketId,ticketNumber:booking.queueTicketNumber,lookupCode:booking.queueTicketLookupCode,status:booking.queueTicketStatus},alreadyCheckedIn:true};
    }
    if (booking.queueTicketId || booking.checkedInAt) {
      const error = new Error("This booking has already been checked in.");
      error.statusCode = 409;
      throw error;
    }

    // Check-in and dispatch must use the same database clock. An application
    // clock that runs ahead must not create a ticket that appears uncallable.
    const checkedInAt = new Date((await client.query('SELECT clock_timestamp() AS now')).rows[0].now);
    const windowState = getCheckInWindowState(booking, checkedInAt);
    if (windowState.isTooEarly) {
      const error = new Error("This booking is not inside the check-in window yet.");
      error.statusCode = 409;
      throw error;
    }
    if (windowState.isLate && (customerArrival || !overrideWindow)) {
      const error = new Error(customerArrival
        ? "The customer arrival window has closed. Ask the vendor to reschedule your booking."
        : "This booking is outside the check-in window. Use a late check-in override to continue.");
      error.statusCode = 409;
      throw error;
    }

    await bookingResourceReservationService.assertBookingReservationCurrent({ client, booking });
    const queueExecution=await queueTypes.execution(client,{tenantId:String(tenant._id),locationId:String(location._id)});
    const expectedExecution=booking.selectionContractVersion===4?'resource':'simple';
    if(queueExecution.type!==expectedExecution||!queueExecution.capabilities[expectedExecution])throw Object.assign(new Error('This booking needs staff review before check-in because the location’s queue setup or plan changed. Its reservation has been kept.'),{statusCode:409,code:'BOOKING_QUEUE_TYPE_RESOLUTION_REQUIRED'});
    await queueService.assertQueueIntakeOpen(tenant, location, { client });
    const ticket = await queueService.createTicketForTenantInTransaction(client, {
      tenant,
      location,
      userId: booking.customerUserId,
      customerName: booking.customerName,
      customerEmail: booking.customerEmail,
      customerPhone: booking.customerPhone,
      notifyByEmail: booking.notifyByEmail,
      notifyBySms: booking.notifyBySms,
      joinChannel: customerArrival ? "online" : "vendor",
      notes: [
        `${customerArrival ? "Customer arrived" : "Staff checked in customer"} from booking ${booking.reference}.`,
        windowState.isLate ? `Late override: ${String(overrideReason || "vendor override").trim()}` : ""
      ].filter(Boolean).join(" "),
      servicePriorityBand: "checked_in_booking"
    }, { existingWork: true, queueExecutionType:booking.selectionContractVersion===4?"resource":"simple" });

    if(booking.selectionContractVersion===4)await require('./bookingQueuePlanAdapterV4').captureLinkedPlan(client,{
      tenant,location,ticket,booking,actorUserId:user?._id,actorRole:customerArrival?'customer':'vendor'
    });
    else await ticketServicePlanService.captureBookingPlan(client, {
      tenant, location, ticket, booking, actorUserId: user?._id
    });

    const updatedBooking = await bookingRepository.updateBooking(
      booking._id,
      {
        queueTicketId: ticket._id,
        checkedInAt: checkedInAt.toISOString(),
        checkedInByUserId: user?._id || null
      },
      { client, requireUnarrived: true }
    );
    await advanceBookingScope(client, booking);
    return { booking: updatedBooking, ticket };
  };
  const result = customerArrival
    ? await withCustomerBookingTransaction({ user, bookingId, validateUnarrived: false }, checkIn)
    : await withVendorBookingTransaction({ tenant, location, bookingId, user,
      permission: "tenant.queue.operate", validateUnarrived: false }, checkIn);

  if (result.alreadyCheckedIn) {
    return { booking: result.booking, ticket: buildLinkedQueueTicketSummary(result.ticket) };
  }
  await queueService.maybeNotifyUpcomingTickets(tenant, { location });
  await queueService.maybeAutoPauseQueueDay(tenant, { location });
  await queueService.publishSnapshot(tenant, {
    lookupCode: result.ticket.lookupCode,
    location
  });
  pushNotificationService.notifyCustomerBookingUpdate({
    booking: result.booking,
    action: "checked_in"
  }).catch((error) => {
    console.warn("[web-push-customer-booking-check-in-skipped]", error.message);
  });

  return {
    booking: result.booking,
    ticket: buildLinkedQueueTicketSummary(result.ticket)
  };
}

async function markVendorBookingNoShow({ tenant, location, bookingId, user }) {
  const updated = await withVendorBookingTransaction({ tenant, location, bookingId, user, permission: "tenant.queue.operate" }, async ({ client, ledger, booking }) => {
    if (!["confirmed", "rescheduled"].includes(booking.status)) {
      const error = new Error("Only confirmed or rescheduled bookings can be marked as no-show.");
      error.statusCode = 409;
      throw error;
    }

    const windowState = getCheckInWindowState(booking);
    if (!windowState.isLate) {
      const error = new Error("This booking is not late enough to mark as no-show.");
      error.statusCode = 409;
      throw error;
    }

    const updated = await bookingRepository.updateBooking(booking._id, {
      status: "canceled",
      noShowAt: new Date().toISOString(),
      noShowByUserId: user?._id || null
    }, { client, requireUnarrived: true });
    await bookingResourceReservationService.cancelBookingReservations({ client, ledger, booking });
    await advanceBookingScope(client, booking);
    return updated;
  });

  const message = `${updated.tenantName}: Your booking request ${updated.reference} was cancelled as a no-show.`;
  if (await canSendVendorBookingUpdate(updated)) {
    await notificationService.sendEmail({
      to: updated.customerEmail,
      ...bookingEmail(updated, { subject: `${updated.tenantName}: booking no-show`, message }),
      tenantId: updated.tenantId,
      purpose: "booking_no_show",
      metadata: { bookingId: updated._id, reference: updated.reference }
    });
  }
  if (updated.notifyBySms && updated.customerPhone) {
    await notificationService.sendSms({
      to: updated.customerPhone,
      body: message
    });
  }
  pushNotificationService.notifyCustomerBookingUpdate({
    booking: updated,
    action: "no_show"
  }).catch((error) => {
    console.warn("[web-push-customer-booking-no-show-skipped]", error.message);
  });

  return updated;
}

module.exports = {
  _setQueueServiceForTest: setQueueServiceForTest,
  _getCheckInWindowState: getCheckInWindowState,
  createComposedBookingPlan: loadComposedBookingPlan,
  materializeComposedBookingPlanAt: materializeComposedPlanAt,
  applySelectionDurations,
  snapshotBookingBundleItems,
  applyQuotedBundlePrices,
  cancelCustomerBooking,
  assertServiceScheduleAvailability,
  assertComposedBookingPlanAt,
  checkInVendorBooking,
  checkInCustomerBooking,
  createCustomerBooking,
  createVendorGuestBooking,
  quoteVendorGuestBooking,
  quoteVendorGuestResourceBooking,
  createCustomerPaymentProofAccess,
  createCustomerPaymentProofUpload,
  uploadCustomerPaymentProofDirect,
  createVendorPaymentProofAccess,
  attachVendorGuestPaymentProof,
  expirePendingBookingsForCustomer,
  expirePendingBookingsForTenant,
  expirePendingBookingsForLocation,
  evaluateComposedBookingSlots,
  notifyDueCheckInReminderBookings,
  listBookingSlots,
  listGroupFundedCandidateSlots,
  listVendorBookingRescheduleSlots,
  markVendorBookingNoShow,
  rejectVendorBookingPayment,
  submitCustomerPaymentProof,
  rescheduleVendorBooking,
  updateVendorBookingStatus,
  verifyVendorBookingPayment
};

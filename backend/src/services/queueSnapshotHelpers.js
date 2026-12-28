const { surfaceOrigins } = require("./browserSurfaceUrls");
const counterDispatchService = require("./counterDispatchService");
const { customerQueueLifecycle } = require('./customerQueueLifecycle');
const { EMAIL_QUOTA_POLICY } = require("./queueEmailJourneyService");
const serviceCounterRepository = require("../repositories/serviceCounters");
const queueDayRepository = require("../repositories/queueDays");
const env = require("../config/env");
const publicBoardThemeRepository = require("../repositories/publicBoardThemes");
const queueDayClosureRepository = require("../repositories/queueDayClosures");
const queueDayPauseRepository = require("../repositories/queueDayPauses");
const storeLocationRepository = require("../repositories/storeLocations");
const ticketRepository = require("../repositories/tickets");
const serviceTimingRepository = require("../repositories/serviceTiming");
const waitTimePredictionRepository = require("../repositories/waitTimePredictions");
const queueFeeService = require("./queueFeeService");
const storeHoursService = require("./storeHoursService");
const { predictWaitTime } = require("./waitTimePredictor");
const { buildServiceTimeContext, estimateLinearWaitingTicket } = require("./queueEstimationInputs");
const {
  getDateKey,
  getQueueIntakeState,
  redactPublicContactDetails
} = require("./queueHelpers");
const { buildJoinUrl } = require("../publicLinks.ts");
const { pool: dbPool } = require("../config/db");

async function activeResourceService(tenantId, locationId) {
  if (!locationId) return { activeCount: 0, requestLabel: null };
  const result = await dbPool.query(`SELECT count(*)::integer AS active_count,
    CASE WHEN count(*)=1 THEN max(t.ticket_number) ELSE NULL END AS request_label
    FROM ticket_service_plans p
    JOIN queue_stage_attempts a ON a.id=p.stage_attempt_id
      AND a.tenant_id=p.tenant_id AND a.location_id=p.location_id
      AND a.ticket_id=p.ticket_id
    JOIN tickets t ON t.id=p.ticket_id
      AND t.tenant_id=p.tenant_id AND t.location_id=p.location_id
    WHERE p.tenant_id=$1 AND p.location_id=$2 AND a.state='in_service'
      AND t.service_started_at IS NOT NULL AND t.service_ended_at IS NULL
      AND EXISTS (SELECT 1 FROM resource_allocations r
        WHERE r.tenant_id=p.tenant_id AND r.location_id=p.location_id
          AND r.ticket_id=p.ticket_id AND r.released_at IS NULL)`,
  [tenantId, locationId]);
  const row = result.rows[0];
  return { activeCount: row?.active_count || 0, requestLabel: row?.request_label || null };
}

async function resolveLocation(tenant, options = {}) {
  if (options.location) {
    return options.location;
  }

  if (options.locationSlug) {
    const location = await storeLocationRepository.findLocationByTenantAndSlug(
      tenant._id,
      options.locationSlug
    );
    if (location) {
      return location;
    }
  }

  return storeLocationRepository.findPrimaryLocationByTenantId(tenant._id);
}

async function buildQueueSnapshot(tenant, options = {}, getTenantUsage) {
  const location = await resolveLocation(tenant, options);
  let locationId = location?._id;
  let snapshotLocation = location;
  const lookupTicket = options.lookupCode
    ? await ticketRepository.findTicketByTenantAndLookupCode(
        tenant._id,
        options.lookupCode.toUpperCase()
      )
    : null;

  if (lookupTicket?.locationId) {
    const ticketLocation = await storeLocationRepository.findLocationById(lookupTicket.locationId);
    if (ticketLocation && String(ticketLocation.tenantId) === String(tenant._id)) {
      snapshotLocation = ticketLocation;
      locationId = ticketLocation._id;
    }
  }

  const locationToUse = snapshotLocation;
  const dateKey =
    options.queueDateKey ||
    getDateKey(new Date(), locationToUse?.timezone || env.appTimezone || "Asia/Manila");
  const queueDayClosure = locationToUse
    ? await queueDayClosureRepository.findActiveClosure(tenant._id, locationToUse._id, dateKey)
    : null;
  const queueDayPause = locationToUse
    ? await queueDayPauseRepository.findActivePause(tenant._id, locationToUse._id, dateKey)
    : null;
  const overflowDateKey = queueDayClosure?.nextQueueDateKey || dateKey;
  const called = await ticketRepository.listCalledTickets(tenant._id, { locationId });
  // Baseline estimates retain the current day's inputs; unresolved calls remain
  // visible across days for counter occupancy and explicit staff resolution.
  const currentDayCalled = called.find(ticket => ticket.dateKey === dateKey) || null;
  const calledTickets = called.map(ticket => counterDispatchService.formatCalledTicket(ticket, locationToUse?.queueType));
  // Preserve all called/started tickets above for history, timing and explicit
  // outcomes. Dispatch advice uses the same resource-backed lane rule as claim.
  const dispatchCalled = await ticketRepository.listCalledTickets(tenant._id, {
    locationId, excludeAllocatedService: true
  });
  const counters = locationId ? await serviceCounterRepository.listCountersByLocationId(locationId) : [];
  const readyWaitingCount = locationId
    ? await ticketRepository.countReadyWaitingTickets(tenant._id, { locationId, dateKey }) : 0;
  const queueOpen = !queueDayClosure && (locationToUse?.queueLifecycleMode !== "enforced"
    || await queueDayRepository.isOpenForDispatch(tenant._id, locationId, dateKey));
  const counterDispatch = counterDispatchService.buildCounterDispatch(counters, dispatchCalled.map(ticket => counterDispatchService.formatCalledTicket(ticket, locationToUse?.queueType)), readyWaitingCount, queueOpen);
  const waitingTickets = await ticketRepository.listWaitingTickets(tenant._id, { locationId, dateKey });
  const overflowTickets = await ticketRepository.listWaitingTickets(tenant._id, {
    locationId,
    dateKey: overflowDateKey,
    onlyCarriedOver: true,
    limit: 50
  });
  const pendingCarryOverTickets = await ticketRepository.listPendingCarryOverTickets(
    tenant._id,
    { locationId, limit: 50 }
  );
  const recoveryTickets = await ticketRepository.listSkippedTickets(tenant._id, {
    locationId,
    dateKey,
    limit: 20
  });
  const history = await ticketRepository.listHistoryTickets(tenant._id, {
    limit: 30,
    dateKey,
    locationId
  });
  const unfinishedServiceTiming = options.includeServiceTiming
    ? await serviceTimingRepository.listUnfinished(tenant._id, locationId)
    : [];
  const servedToday = await ticketRepository.countServedToday(tenant._id, dateKey, { locationId });
  const activeResource = locationToUse?.queueType === "resource"
    ? await activeResourceService(tenant._id, locationId)
    : { activeCount: 0, requestLabel: null };
  const usage = await getTenantUsage(tenant._id);
  const queueFee = await queueFeeService.getQueueFeeForTenant(tenant._id);
  const activeSubscription = await queueFeeService.getActiveTenantSubscription(tenant._id);
  const openStatus = locationToUse
    ? await storeHoursService.getOpenStatus(locationToUse)
    : { isOpen: true, timezone: "Asia/Manila", summary: "Open 24 hours", today: null, nextOpenAt: null };
  const hours = locationToUse ? await storeLocationRepository.listHoursByLocationId(locationToUse._id) : [];
  const publicBoardTheme = await publicBoardThemeRepository.getResolvedTheme(
    tenant._id,
    locationToUse?._id
  );
  const businessProfileTheme = await publicBoardThemeRepository.getResolvedTheme(
    tenant._id,
    undefined,
    { mediaOnly: true }
  );

  const nextUp = waitingTickets.slice(0, 10).map((ticket, index) => ({
    id: String(ticket._id),
    ticketNumber: ticket.ticketNumber,
    customerName: ticket.customerName,
    customerDisplayName: ticket.customerDisplayName || null,
    status: ticket.status,
    position: index + 1,
    joinChannel: ticket.joinChannel,
    createdAt: ticket.createdAt,
    isCarriedOver: Boolean(ticket.carriedOverAt || ticket.carryOverCount > 0),
    carryOverCount: ticket.carryOverCount || 0,
    carriedOverAt: ticket.carriedOverAt || null,
    servicePriorityBand: ticket.servicePriorityBand || "normal",
    linkedBookingReference: ticket.linkedBookingReference || null,
    bookingScheduledStartAt: ticket.linkedBookingEstimation?.scheduledStartAt || null
  }));

  const pendingOverflow = pendingCarryOverTickets.map((ticket) => ({
    id: String(ticket._id),
    ticketNumber: ticket.ticketNumber,
    customerName: ticket.customerName,
    customerDisplayName: ticket.customerDisplayName || null,
    status: ticket.status,
    position: null,
    joinChannel: ticket.joinChannel,
    createdAt: ticket.createdAt,
    isCarriedOver: false,
    carryOverCount: ticket.carryOverCount || 0,
    carriedOverAt: ticket.carriedOverAt || null,
    carryOverExpiresAt: ticket.carryOverExpiresAt || null,
    servicePriorityBand: ticket.servicePriorityBand || "normal"
  }));
  const activatedOverflow = overflowTickets.map((ticket, index) => ({
    id: String(ticket._id),
    ticketNumber: ticket.ticketNumber,
    customerName: ticket.customerName,
    customerDisplayName: ticket.customerDisplayName || null,
    status: ticket.status,
    position: index + 1,
    joinChannel: ticket.joinChannel,
    createdAt: ticket.createdAt,
    isCarriedOver: true,
    carryOverCount: ticket.carryOverCount || 0,
    carriedOverAt: ticket.carriedOverAt || null,
    carryOverExpiresAt: ticket.carryOverExpiresAt || null,
    servicePriorityBand: ticket.servicePriorityBand || "normal"
  }));
  const overflow = [...pendingOverflow, ...activatedOverflow];

  let focusTicket = null;
  if (lookupTicket) {
    const predictionDateKey = lookupTicket.dateKey || dateKey;
    const isSnapshotDate = predictionDateKey === dateKey;
    const predictionWaitingTickets = lookupTicket.status === "waiting"
      ? isSnapshotDate
        ? waitingTickets
        : await ticketRepository.listWaitingTickets(tenant._id, {
            locationId,
            dateKey: predictionDateKey
          })
      : [];
    const position = lookupTicket.status === "waiting"
      ? predictionWaitingTickets.findIndex(
          (waitingTicket) => String(waitingTicket._id) === String(lookupTicket._id)
        ) + 1
      : null;
    const predictionCurrent = lookupTicket.status !== "waiting" || isSnapshotDate
      ? currentDayCalled
      : await ticketRepository.findCurrentCalledTicket(tenant._id, {
          locationId,
          dateKey: predictionDateKey
        });
    const predictionPause = lookupTicket.status !== "waiting" || isSnapshotDate || !locationId
      ? queueDayPause
      : await queueDayPauseRepository.findActivePause(
          tenant._id,
          locationId,
          predictionDateKey
        );

    const serviceTimeContext = buildServiceTimeContext({
      ticket: lookupTicket,
      position: position || 0,
      waitingTickets: predictionWaitingTickets,
      currentTicket: predictionCurrent,
      averageServiceMinutes: tenant.averageServiceMinutes
    });
    const prediction = predictWaitTime({
      position: position || 0,
      waitingCount: predictionWaitingTickets.length,
      averageServiceMinutes: tenant.averageServiceMinutes,
      priorityBand: lookupTicket.servicePriorityBand || "normal",
      currentTicketCalledAt: predictionCurrent?.calledAt || null,
      queuePaused: Boolean(predictionPause),
      serviceTimeContext
    });

    if (
      lookupTicket.status === "waiting" &&
      position > 0 &&
      env.waitTimePredictionCaptureEnabled
    ) {
      void waitTimePredictionRepository.recordPrediction({
        ticketId: lookupTicket._id,
        tenantId: tenant._id,
        locationId,
        queueDateKey: predictionDateKey,
        predictorVersion: prediction.predictorVersion,
        featureHash: prediction.featureHash,
        sampleBucket: prediction.sampleBucket,
        observedAt: prediction.observedAt,
        features: prediction.features,
        predictedWaitMinutes: prediction.estimatedWaitMinutes
      }).catch((error) => {
        console.error("Wait-time prediction sample capture failed.", error);
      });
    }

    const useLinearEstimate = lookupTicket.status === "waiting" && position > 0
      && locationId && String(lookupTicket.locationId) === String(locationId)
      && (locationToUse?.queueType || "simple") === "simple";
    const customerEstimates = useLinearEstimate
      ? estimateLinearWaitingTicket({
          serviceTimeContext,
          currentTicket: predictionCurrent,
          serviceTimingEnabled: locationToUse?.serviceTimingEnabled === true,
          observedAt: prediction.observedAt
        })
      : { estimatedWaitMinutes: prediction.estimatedWaitMinutes };

    const assignedCounterId = String(lookupTicket.serviceCounterId ?? "");
    const calledForArrival = lookupTicket.status === "called" && !lookupTicket.customerConfirmedAt
      && !lookupTicket.serviceStartedAt && !lookupTicket.serviceEndedAt && !lookupTicket.serviceOutcome;
    const assignedCounter = calledForArrival && /^[1-9]\d*$/u.test(assignedCounterId)
      && locationId != null && String(lookupTicket.locationId) === String(locationId)
      && String(lookupTicket.tenantId) === String(tenant._id)
      ? counters.find((counter) => counter.isActive === true && String(counter._id) === assignedCounterId
        && String(counter.locationId) === String(locationId) && String(counter.tenantId) === String(tenant._id))
      : null;
    const serviceCounterName = typeof assignedCounter?.name === "string" ? assignedCounter.name.trim() : "";

    focusTicket = {
      id: String(lookupTicket._id),
      lookupCode: lookupTicket.lookupCode,
      ticketNumber: lookupTicket.ticketNumber,
      customerName: lookupTicket.customerName,
      customerDisplayName: lookupTicket.customerDisplayName || null,
      status: lookupTicket.status,
      queueLifecycle: customerQueueLifecycle(lookupTicket),
      customerConfirmedAt: lookupTicket.customerConfirmedAt || null,
      ...(serviceCounterName ? { serviceCounterName } : {}),
      barcodeRotationRequired: Boolean(lookupTicket.barcodeRotationEnabled || (lookupTicket.userId && !lookupTicket.developerProjectId)),
      serviceStartedAt: lookupTicket.serviceStartedAt || null,
      serviceEndedAt: lookupTicket.serviceEndedAt || null,
      ...(lookupTicket.status === "served" ? { servedAt: lookupTicket.servedAt || null } : {}),
      serviceOutcome: lookupTicket.serviceOutcome || null,
      statusReason: lookupTicket.statusReason || null,
      isCarriedOver: Boolean(
        lookupTicket.servicePriorityBand === "carry_over" ||
        lookupTicket.carriedOverAt ||
        lookupTicket.carryOverCount > 0
      ),
      carryOverCount: lookupTicket.carryOverCount || 0,
      servicePriorityBand: lookupTicket.servicePriorityBand || "normal",
      carryOverExpiresAt: lookupTicket.carryOverExpiresAt || null,
      currentQueueDayId: lookupTicket.currentQueueDayId || null,
      linkedBookingReference: lookupTicket.linkedBookingReference || null,
      linkedBookingId: lookupTicket.linkedBookingEstimation?.id || null,
      bookingScheduledStartAt: lookupTicket.linkedBookingEstimation?.scheduledStartAt || null,
      notifyByEmail: Boolean(lookupTicket.notifyByEmail && lookupTicket.customerEmail),
      emailJourneyMode: lookupTicket.emailJourneyMode || "not_eligible",
      position: position || null,
      ...customerEstimates,
      joinedAt: lookupTicket.createdAt
    };
  }

  return {
    emailQuotaPolicy: EMAIL_QUOTA_POLICY,
    tenant: redactPublicContactDetails({
      id: String(tenant._id),
      name: tenant.publicProfileDisplayName || tenant.name,
      businessName: tenant.name,
      publicProfileDescription: tenant.publicProfileDescription || "",
      slug: tenant.slug,
      publicProfileCategory: tenant.publicProfileCategory || "",
      businessCategoryId: tenant.businessCategoryId || null,
      queuePrefix: tenant.queuePrefix,
      averageServiceMinutes: tenant.averageServiceMinutes,
      notificationThreshold: tenant.notificationThreshold,
      autoPauseEnabled: Boolean(tenant.autoPauseEnabled),
      autoPauseThreshold: tenant.autoPauseThreshold ?? null,
      autoResumeEnabled: Boolean(tenant.autoResumeEnabled),
      autoResumeVacancyPercent: tenant.autoResumeVacancyPercent ?? null,
      joinUrl: buildJoinUrl(surfaceOrigins(env).customer, tenant.slug, locationToUse?.slug),
      monitorUrl: locationToUse?.queueBoardId ? `${surfaceOrigins(env).vendor}/queue-board/${locationToUse.queueBoardId}` : "",
      isActive: Boolean(activeSubscription),
      queueFee
    }),
    location: redactPublicContactDetails(
      locationToUse
        ? {
            id: String(locationToUse._id),
            tenantId: String(locationToUse.tenantId),
            name: locationToUse.name,
            slug: locationToUse.slug,
            addressLine1: locationToUse.addressLine1,
            addressLine2: locationToUse.addressLine2,
            city: locationToUse.city,
            province: locationToUse.province,
            postalCode: locationToUse.postalCode,
            country: locationToUse.country,
            timezone: locationToUse.timezone,
            serviceTimingEnabled: locationToUse.serviceTimingEnabled === true,
            queueType: locationToUse.queueType || "simple",
            isPrimary: locationToUse.isPrimary,
            isActive: locationToUse.isActive,
            joinUrl: buildJoinUrl(surfaceOrigins(env).customer, tenant.slug, locationToUse.slug),
            monitorUrl: locationToUse.queueBoardId ? `${surfaceOrigins(env).vendor}/queue-board/${locationToUse.queueBoardId}` : "",
            openStatus,
            hours: hours.map((hour) => ({
              weekday: hour.weekday,
              opensAt: hour.opensAt,
              closesAt: hour.closesAt,
              isClosed: hour.isClosed
            }))
          }
        : null
    ),
    publicBoardTheme,
    businessProfileTheme,
    queueDay: {
      isClosed: Boolean(queueDayClosure),
      isPaused: Boolean(queueDayPause) && !queueDayClosure,
      queueDateKey: dateKey,
      closedAt: queueDayClosure?.closedAt || queueDayClosure?.createdAt || null,
      reopenedAt: queueDayClosure?.reopenedAt || null,
      closureReason: queueDayClosure?.closureReason || null,
      pausedAt: queueDayPause?.pausedAt || queueDayPause?.createdAt || null,
      resumedAt: queueDayPause?.resumedAt || null,
      pauseReason: queueDayPause?.pauseReason || null,
      pauseMode: queueDayPause?.pauseMode || null
    },
    queueIntake: getQueueIntakeState({
      waitingCount: waitingTickets.length,
      autoPauseEnabled: tenant.autoPauseEnabled,
      autoPauseThreshold: tenant.autoPauseThreshold,
      autoResumeEnabled: tenant.autoResumeEnabled,
      autoResumeVacancyPercent: tenant.autoResumeVacancyPercent,
      isPaused: Boolean(queueDayPause) && !queueDayClosure,
      pauseMode: queueDayPause?.pauseMode || null
    }),
    stats: {
      waitingCount: waitingTickets.length,
      servedToday,
      currentTicketNumber: calledTickets[0]?.ticketNumber || null,
      estimatedWaitMinutes: predictWaitTime({
        position: waitingTickets.length,
        waitingCount: waitingTickets.length,
        averageServiceMinutes: tenant.averageServiceMinutes
      }).estimatedWaitMinutes
    },
    activeResourceService: activeResource,
    // Compatibility summary only; vendor actions use a counter lane and ticket ID.
    current: calledTickets[0] || null,
    calledTickets,
    readyWaitingCount,
    counterDispatch,
    nextUp,
    overflow,
    recovery: recoveryTickets.map((ticket) => ({
      id: String(ticket._id),
      lookupCode: ticket.lookupCode,
      ticketNumber: ticket.ticketNumber,
      customerName: ticket.customerName,
      status: ticket.status,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      rejoinDeadlineAt: ticket.rejoinDeadlineAt || null,
      servicePriorityBand: ticket.servicePriorityBand || "normal"
    })),
    history: history.map((ticket) => ({
      id: String(ticket._id),
      lookupCode: ticket.lookupCode,
      ticketNumber: ticket.ticketNumber,
      customerName: ticket.customerName,
      status: ticket.status,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      rejoinDeadlineAt: ticket.rejoinDeadlineAt || null,
      servicePriorityBand: ticket.servicePriorityBand || "normal"
    })),
    unfinishedServiceTiming,
    usage,
    focusTicket
  };
}

module.exports = {
  buildQueueSnapshot,
  resolveLocation,
  activeResourceService
};

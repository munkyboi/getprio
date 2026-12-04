const { expirePendingCarryOvers } = require("./queueCarryOverExpiryService");
const db = require("../config/db");
const env = require("../config/env");
const queueDays = require("../repositories/queueDays");
const queueEvents = require("../repositories/queueEvents");
const outbox = require("../repositories/queueNotificationOutbox");
const waitTimePredictionRepository = require("../repositories/waitTimePredictions");
const storeLocations = require("../repositories/storeLocations");
const { withVendorQueueTransaction } = require("./vendorQueueTransactionService");
const permissions = require("./permissions");
const { withQueueDayReconciliationTransaction } = require("../repositories/resourceLedger");
const { formatTicketNumber } = require("./queueHelpers");
const {
  getWarningPhase,
  resolveEffectiveStoreInterval,
  resolveNextEffectiveStoreInterval
} = require("./queueDayTime");

const CARRY_OVER_DAYS = 7;

function stateError(message, code, statusCode = 409) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function reconciliationUnavailable(error) {
  if (String(error?.code || "").startsWith("QUEUE_")) {
    return error;
  }
  const unavailable = stateError(
    "Queue state could not be reconciled safely. Please retry.",
    "QUEUE_RECONCILIATION_UNAVAILABLE",
    503
  );
  unavailable.cause = error;
  return unavailable;
}

function queueDateKey(queueDay) {
  return String(queueDay.businessDate).replace(/-/g, "");
}

function eventState(queueDay) {
  if (!queueDay) {
    return null;
  }
  return {
    state: queueDay.state,
    intakeMode: queueDay.intakeMode,
    currentClosesAt: queueDay.currentClosesAt,
    version: queueDay.version,
    deadlineVersion: queueDay.deadlineVersion
  };
}

async function recordLifecycleEvent(client, queueDay, eventType, options = {}) {
  return queueEvents.createLifecycleEvent({
    ticketId: options.ticketId,
    tenantId: queueDay.tenantId,
    locationId: queueDay.locationId,
    queueDayId: queueDay._id,
    queueDateKey: queueDateKey(queueDay),
    eventType,
    fromStatus: options.fromStatus,
    toStatus: options.toStatus,
    actorUserId: options.actorUserId,
    actorRole: options.actorRole,
    source: options.source || "system",
    eventKey: options.eventKey,
    correlationKey: options.correlationKey,
    reasonCode: options.reasonCode,
    deadlineVersion: options.deadlineVersion ?? queueDay.deadlineVersion,
    previousState: options.previousState,
    nextState: options.nextState,
    staffNote: options.note,
    metadata: options.metadata
  }, { client });
}

async function enqueueStaffIntent(client, event, queueDay, templateName, options = {}) {
  if (!event) {
    return;
  }
  await outbox.enqueue({
    idempotencyKey: `${event.eventKey}:staff:web_push`,
    queueEventId: event._id,
    queueDayId: queueDay._id,
    tenantId: queueDay.tenantId,
    recipientKey: `tenant:${queueDay.tenantId}:location:${queueDay.locationId}:queue-operators`,
    channel: "web_push",
    templateName,
    payload: {
      queueDayId: queueDay._id,
      locationId: queueDay.locationId,
      businessDate: queueDay.businessDate,
      currentClosesAt: queueDay.currentClosesAt,
      deadlineVersion: queueDay.deadlineVersion,
      ...options.payload
    },
    aggregateVersion: queueDay.version,
    deadlineVersion: queueDay.deadlineVersion,
    expiresAt: options.expiresAt || null
  }, { client });
}

async function enqueueAdminEmailIntent(client, event, queueDay, templateName, options = {}) {
  if (!event) {
    return;
  }
  await outbox.enqueue({
    idempotencyKey: `${event.eventKey}:staff-admins:email`,
    queueEventId: event._id,
    queueDayId: queueDay._id,
    tenantId: queueDay.tenantId,
    recipientKey: `tenant:${queueDay.tenantId}:location:${queueDay.locationId}:queue-admins`,
    channel: "email",
    templateName,
    payload: {
      queueDayId: queueDay._id,
      locationId: queueDay.locationId,
      businessDate: queueDay.businessDate,
      currentClosesAt: queueDay.currentClosesAt,
      deadlineVersion: queueDay.deadlineVersion,
      ...options.payload
    },
    aggregateVersion: queueDay.version,
    deadlineVersion: queueDay.deadlineVersion
  }, { client });
}

async function recordReconciliationFailure(queueDayId, error, scope) {
  if (!scope) return null;
  return withQueueDayReconciliationTransaction({ pool: db.pool, ...scope }, async (client) => {
    const queueDay = await queueDays.findById(queueDayId, { client, forUpdate: true });
    if (queueDay?.state !== "open" || queueDay.tenantId !== scope.tenantId || queueDay.locationId !== scope.locationId) {
      return null;
    }
    await queueDays.recordReconciliationError(queueDayId, error.message, { client });
    queueDay.reconciliationAttemptCount += 1;
    const event = await recordLifecycleEvent(
      client,
      queueDay,
      "queue_day_reconciliation_failed",
      {
        source: "scheduled_reconciliation",
        reasonCode: "reconciliation_error",
        eventKey: `queue-day:${queueDay._id}:reconciliation-failed:${queueDay.reconciliationAttemptCount}`,
        previousState: eventState(queueDay),
        nextState: eventState(queueDay),
        metadata: {
          attemptCount: queueDay.reconciliationAttemptCount,
          error: String(error?.message || error || "Reconciliation failed").slice(0, 500)
        }
      }
    );
    await enqueueStaffIntent(client, event, queueDay, "queue_reconciliation_failed");
    await enqueueAdminEmailIntent(client, event, queueDay, "queue_reconciliation_failed");
    return event;
  });
}

async function activatePendingCarryOvers(client, tenant, location, queueDay) {
  const pending = await client.query(
    `SELECT id
     FROM tickets
     WHERE tenant_id = $1
       AND location_id = $2
       AND status = 'pending_carry_over'
       AND carry_over_consumed = FALSE
       AND carry_over_expires_at > clock_timestamp()
     ORDER BY pending_carry_over_since, id
     FOR UPDATE`,
    [Number(tenant._id), Number(location._id)]
  );

  let activated = 0;
  for (const row of pending.rows) {
    // Time can advance while the pending-ticket lock waits.
    const eligible = (await client.query(`SELECT id FROM tickets WHERE id=$1
      AND status='pending_carry_over' AND carry_over_consumed=FALSE
      AND carry_over_expires_at > clock_timestamp()`, [row.id])).rows.length;
    if (!eligible) continue;
    const sequence = await queueDays.allocateSequence(queueDay._id, { client });
    if (sequence == null) {
      throw stateError("Queue intake changed while carry-over tickets were activating.", "QUEUE_STATE_CHANGED");
    }
    const displayNumber = formatTicketNumber(tenant.queuePrefix || "P", sequence);
    await client.query(
      `UPDATE tickets
       SET status = 'waiting',
           status_reason = 'carry_over_activated',
           current_queue_day_id = $2,
           ticket_number = $3,
           sequence = $4,
           date_key = $5,
           queue_date_key = $5,
           carried_over_at = NOW(),
           carry_over_count = carry_over_count + 1,
           carry_over_consumed = TRUE,
           service_priority_band = 'carry_over',
           updated_at = NOW()
       WHERE id = $1`,
      [Number(row.id), Number(queueDay._id), displayNumber, sequence, queueDateKey(queueDay)]
    );
    await client.query(
      `INSERT INTO queue_ticket_segments (
         ticket_id, queue_day_id, display_number, sequence, priority_band
       )
       VALUES ($1, $2, $3, $4, 'carry_over')
       ON CONFLICT (ticket_id, queue_day_id) DO NOTHING`,
      [Number(row.id), Number(queueDay._id), displayNumber, sequence]
    );
    await recordLifecycleEvent(client, queueDay, "ticket_carry_over_activated", {
      ticketId: row.id,
      fromStatus: "pending_carry_over",
      toStatus: "waiting",
      source: "system",
      reasonCode: "carry_over_activated",
      eventKey: `ticket:${row.id}:queue-day:${queueDay._id}:carry-over-activated`
    });
    activated += 1;
  }
  return activated;
}

async function resumeExistingQueueDay(client, previousOpen, interval, options) {
  const resumed = await queueDays.resumeAtInterval(previousOpen._id, {
    timezone: interval.timezone,
    effectiveOpensAt: interval.opensAt,
    effectiveClosesAt: interval.closesAt,
    expectedVersion: options.expectedVersion
  }, { client });
  if (!resumed) {
    throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
  }
  await outbox.obsoleteStaleWarnings(resumed._id, resumed.deadlineVersion, { client });
  const event = await recordLifecycleEvent(client, resumed, "queue_day_break_ended", {
    actorUserId: options.actorUserId,
    actorRole: options.actorRole,
    source: options.source || "vendor",
    reasonCode: "next_store_window_open",
    eventKey: `queue-day:${resumed._id}:version:${resumed.version}:break-ended`,
    previousState: eventState(previousOpen),
    nextState: eventState(resumed),
    note: options.note
  });
  await enqueueStaffIntent(client, event, resumed, "queue_opened");
  return { queueDay: resumed, activatedCarryOverCount: 0, idempotent: false };
}

async function reconcilePreviousOpenQueueDay(client, tenant, location, previousOpen, interval, now) {
  let reconciledContinuous = false;
  let reconciledDue = false;
  if (previousOpen && new Date(previousOpen.currentClosesAt) <= now) {
    reconciledDue = true;
    const due = await reconcileDueLockedQueueDay(client, previousOpen, now, "request_reconciliation");
    reconciledContinuous = due.continuous === true;
    previousOpen = due.break || due.continuous ? due.queueDay : null;
  }
  if (previousOpen && previousOpen.businessDate !== interval.businessDate) {
    if (new Date(previousOpen.currentClosesAt) > now) {
      throw stateError("Another Queue Day is already open for this location.", "QUEUE_STATE_CHANGED");
    }
    await closeLockedQueueDay(client, tenant, location, previousOpen, {
      source: "request_reconciliation",
      reason: "effective_hours_ended"
    });
  }
  return { previousOpen, reconciledContinuous, reconciledDue };
}

async function openQueueDay(tenant, location, options = {}) {
  return withEnforcedQueueDayTransaction(tenant, location, options, async (client, currentOptions) => {
    options = currentOptions;
    const latestOpen = await queueDays.findLatestByLocation(
      tenant._id,
      location._id,
      { client, state: "open", forUpdate: true }
    );
    const current = (await client.query("SELECT timezone,clock_timestamp() AS now FROM store_locations WHERE id=$1", [location._id])).rows[0];
    const now = new Date(current.now);
    const hours = await storeLocations.listHoursByLocationId(location._id, { client });
    const interval = resolveEffectiveStoreInterval({ now, timezone: current.timezone, hours });
    if (!interval) {
      throw stateError("The queue can only be opened during this location's effective store hours.", "QUEUE_OUTSIDE_EFFECTIVE_HOURS");
    }
    if (latestOpen && new Date(latestOpen.currentClosesAt) <= now
      && options.expectedVersion != null && latestOpen.version !== Number(options.expectedVersion)) {
      throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
    }
    const { previousOpen, reconciledContinuous, reconciledDue } = await reconcilePreviousOpenQueueDay(
      client, tenant, location, latestOpen, interval, now
    );
    if (previousOpen?.businessDate === interval.businessDate) {
      if (previousOpen.intakeMode === "paused") {
        await assertCurrentIntakeWindow(client, previousOpen, location, now);
        return resumeExistingQueueDay(client, previousOpen, interval, {
          ...options, expectedVersion: reconciledDue ? previousOpen.version : options.expectedVersion
        });
      }
      return {
        queueDay: previousOpen,
        activatedCarryOverCount: 0,
        idempotent: !reconciledContinuous
      };
    }
    const existing = await queueDays.lockOrCreate({
      tenantId: tenant._id,
      locationId: location._id,
      businessDate: interval.businessDate
    }, { client });
    if (existing.state === "open") {
      return { queueDay: existing, activatedCarryOverCount: 0, idempotent: true };
    }
    if (existing.state === "closed") {
      throw stateError("This Queue Day is closed.", "QUEUE_DAY_CLOSED");
    }

    const opened = await queueDays.transitionOpen(existing._id, {
      timezone: interval.timezone,
      effectiveOpensAt: interval.opensAt,
      effectiveClosesAt: interval.closesAt,
      actorUserId: options.actorUserId,
      expectedVersion: options.expectedVersion
    }, { client });
    if (!opened) {
      throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
    }
    const event = await recordLifecycleEvent(client, opened, "queue_day_opened", {
      actorUserId: options.actorUserId,
      actorRole: options.actorRole,
      source: options.source || "vendor",
      reasonCode: "manual_open",
      eventKey: `queue-day:${opened._id}:version:${opened.version}:opened`,
      previousState: eventState(existing),
      nextState: eventState(opened),
      note: options.note
    });
    await enqueueStaffIntent(client, event, opened, "queue_opened");
    const activatedCarryOverCount = await activatePendingCarryOvers(client, tenant, location, opened);
    return { queueDay: opened, activatedCarryOverCount, idempotent: false };
  });
}

async function getAuthoritativeQueueDay(tenantId, locationId, options = {}) {
  if (options.businessDate) {
    return queueDays.findByScope(tenantId, locationId, options.businessDate, options);
  }
  return queueDays.findLatestByLocation(tenantId, locationId, options);
}

async function getQueueDayForSnapshot(tenant, location, options = {}) {
  const now = options.now || new Date();
  const openQueueDay = await queueDays.findLatestByLocation(
    tenant._id,
    location._id,
    { state: "open" }
  );
  if (openQueueDay) {
    return {
      queueDay: openQueueDay,
      withinEffectiveHours: new Date(openQueueDay.currentClosesAt) > now,
      businessDate: openQueueDay.businessDate
    };
  }
  const hours = await storeLocations.listHoursByLocationId(location._id);
  const interval = resolveEffectiveStoreInterval({
    now,
    timezone: location.timezone,
    hours
  });
  const localDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: location.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(now);
  const businessDate = interval?.businessDate || localDate;
  const queueDay = await queueDays.findByScope(
    tenant._id,
    location._id,
    businessDate
  );
  return {
    queueDay,
    withinEffectiveHours: Boolean(interval),
    businessDate
  };
}

async function recordShadowComparison(tenant, location, legacyQueueDay, options = {}) {
  const now = options.now || new Date();
  const queueDateKey = legacyQueueDay?.queueDateKey
    || new Intl.DateTimeFormat("en-CA", {
      timeZone: location.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(now).replace(/-/g, "");
  const businessDate = `${queueDateKey.slice(0, 4)}-${queueDateKey.slice(4, 6)}-${queueDateKey.slice(6, 8)}`;
  const queueDay = await queueDays.findByScope(tenant._id, location._id, businessDate);
  const legacyState = legacyQueueDay?.isClosed ? "closed" : "open";
  const legacyIntakeMode = legacyQueueDay?.isPaused ? "paused" : "accepting";
  const shadowState = queueDay?.state || "unopened";
  const shadowIntakeMode = queueDay?.intakeMode || null;
  if (legacyState === shadowState && (
    shadowState !== "open" || legacyIntakeMode === shadowIntakeMode
  )) {
    return null;
  }
  return queueEvents.createLifecycleEvent({
    tenantId: tenant._id,
    locationId: location._id,
    queueDayId: queueDay?._id,
    queueDateKey,
    eventType: "queue_lifecycle_shadow_difference",
    source: "shadow",
    reasonCode: "legacy_authority_difference",
    eventKey: [
      "shadow",
      tenant._id,
      location._id,
      queueDateKey,
      queueDay?.version || 0,
      legacyState,
      legacyIntakeMode
    ].join(":"),
    previousState: {
      state: legacyState,
      intakeMode: legacyState === "open" ? legacyIntakeMode : null
    },
    nextState: eventState(queueDay)
  });
}

async function assertIntakeOpenWithClient(client, tenant, location, options = {}) {
    const queueDay = await getAuthoritativeQueueDay(tenant._id, location._id, {
      client,
      state: "open",
      forUpdate: true
    });
    if (!queueDay) {
      throw stateError("The queue has not been opened by staff.", "QUEUE_DAY_UNOPENED");
    }
    assertSafeQueueIdentity(queueDay._id);
    const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
    if (new Date(queueDay.currentClosesAt) <= now) {
      if (options.reconcileOverdue) {
        const result = await reconcileDueLockedQueueDay(client, queueDay, new Date(now), "request_reconciliation");
        return { overdue: true, ...result };
      }
      const continued = await reconcileDueLockedQueueDay(client, queueDay, new Date(now), "request_reconciliation", {
        continuousOnly: true
      });
      if (continued?.continuous) {
        await client.query("UPDATE resource_ledger_scopes SET revision=revision+1 WHERE tenant_id=$1 AND location_id=$2",
          [tenant._id, location._id]);
        return continued.queueDay;
      }
      throw stateError("The Queue Day has closed.", "QUEUE_DAY_OVERDUE");
    }
    if (queueDay.intakeMode !== "accepting") {
      throw stateError("Queue intake is paused.", "QUEUE_INTAKE_PAUSED");
    }
    return queueDay;
}

async function assertIntakeOpen(tenant, location, options = {}) {
  if (options.client) {
    return assertIntakeOpenWithClient(options.client, tenant, location, options);
  }
  let result;
  try {
    result = await withRequestReconciliationTransaction(tenant, location, client =>
      assertIntakeOpenWithClient(client, tenant, location, {
        reconcileOverdue: true
      })
    );
  } catch (error) {
    throw reconciliationUnavailable(error);
  }
  if (result?.overdue) {
    if (result.continuous) return result.queueDay;
    throw result.break
      ? stateError("Queue intake is paused.", "QUEUE_INTAKE_PAUSED")
      : stateError("The Queue Day has closed.", "QUEUE_DAY_OVERDUE");
  }
  return result;
}

async function closeTicketOutcomes(client, queueDay, options = {}) {
  const stationWaiting=(await client.query(`SELECT a.id,a.ticket_id::text,a.revision::text,a.station_queue_sequence::text,a.station_waiting_at,a.station_queue_date_key,a.arrived_at
    FROM queue_stage_attempts a JOIN ticket_service_plans p ON p.stage_attempt_id=a.id JOIN tickets t ON t.id=p.ticket_id
    WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.arrival_contract_version=1 AND a.state='waiting'
    AND a.station_queue_date_key=$3 AND a.started_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM resource_allocations r WHERE r.ticket_id=t.id AND r.released_at IS NULL)
    AND NOT EXISTS(SELECT 1 FROM resource_ledger_reservations r WHERE r.ticket_id=t.id AND r.state='protected') FOR UPDATE OF a,t`,[queueDay.tenantId,queueDay.locationId,queueDateKey(queueDay)])).rows;
  for(const stage of stationWaiting){
    await recordLifecycleEvent(client,queueDay,'workflow_station_queue_closed',{ticketId:stage.ticket_id,actorUserId:options.actorUserId,actorRole:options.actorRole,source:options.source||'system',eventKey:`station:${stage.id}:revision:${stage.revision}:queue-day:${queueDay._id}:closed`,previousState:{stageState:'waiting',stationQueueSequence:stage.station_queue_sequence,stationWaitingAt:stage.station_waiting_at,stationQueueDateKey:stage.station_queue_date_key,arrivedAt:stage.arrived_at},nextState:{stageState:'awaiting_arrival'},reasonCode:'station_queue_day_closed'});
    await client.query("UPDATE queue_stage_attempts SET state='awaiting_arrival',station_queue_sequence=NULL,station_waiting_at=NULL,station_queue_date_key=NULL,revision=revision+1 WHERE id=$1",[stage.id]);
    await client.query('UPDATE ticket_service_plans SET ticket_revision=ticket_revision+1 WHERE ticket_id=$1',[stage.ticket_id]);
  }
  const result = await client.query(
    `SELECT ticket.id, ticket.status, ticket.carry_over_consumed,
            ticket.notify_by_email, ticket.user_id,
            segment.priority_band,
            EXISTS(SELECT 1 FROM bookings b WHERE b.queue_ticket_id=ticket.id
              AND (b.tenant_id,b.location_id)=(ticket.tenant_id,ticket.location_id)
              AND to_jsonb(b)->>'selection_contract_version'='4') AS resource_booking,
            EXISTS(SELECT 1 FROM resource_allocations a WHERE a.ticket_id=ticket.id
              AND (a.tenant_id,a.location_id)=(ticket.tenant_id,ticket.location_id) AND a.released_at IS NULL) AS live_allocation
     FROM tickets AS ticket
     LEFT JOIN queue_ticket_segments AS segment
       ON segment.ticket_id = ticket.id
      AND segment.queue_day_id = $1
     WHERE ticket.current_queue_day_id = $1
       AND ticket.status IN ('waiting', 'called', 'skipped')
       AND NOT EXISTS(SELECT 1 FROM ticket_service_plans wp WHERE wp.ticket_id=ticket.id AND wp.workflow_mode='multi_station')
     ORDER BY ticket.id
     FOR UPDATE OF ticket`,
    [Number(queueDay._id)]
  );
  const counts = { pendingCarryOver: 0, expired: 0, unserved: 0, skipped: 0 };

  for (const ticket of result.rows) {
    if (ticket.resource_booking) {
      // Closing a queue is neither a service outcome nor permission to break a future promise.
      if (!ticket.live_allocation && options.closeSource === "manual") {
        throw stateError("Resolve checked-in resource bookings before closing: reschedule or cancel the booking explicitly.", "BOOKING_CLOSE_RESOLUTION_REQUIRED");
      }
      await recordLifecycleEvent(client, queueDay, "booking_staff_resolution_required", {
        ticketId: ticket.id, source: options.source || "system", reasonCode: "queue_closed_booking_retained",
        eventKey: `ticket:${ticket.id}:queue-day:${queueDay._id}:booking-retained`
      });
      continue;
    }
    let nextStatus = ticket.status;
    let reasonCode;
    let bookingStatus;
    let refundEligible = false;
    if (ticket.status === "called") {
      nextStatus = "unserved";
      reasonCode = "queue_closed_while_called";
      bookingStatus = "unfulfilled";
      refundEligible = true;
      counts.unserved += 1;
    } else if (ticket.status === "skipped") {
      reasonCode = "queue_closed_after_skip";
      bookingStatus = "missed";
      counts.skipped += 1;
    } else if (ticket.carry_over_consumed || ticket.priority_band === "carry_over") {
      nextStatus = "expired";
      reasonCode = "carry_over_day_closed";
      bookingStatus = "unfulfilled";
      refundEligible = true;
      counts.expired += 1;
    } else {
      nextStatus = "pending_carry_over";
      reasonCode = "queue_closed_carry_over_offered";
      counts.pendingCarryOver += 1;
    }

    await client.query(
      `UPDATE tickets
       SET status = $2,
           status_reason = $3,
           current_queue_day_id = NULL,
           pending_carry_over_since = CASE WHEN $2 = 'pending_carry_over' THEN NOW() ELSE pending_carry_over_since END,
           carry_over_expires_at = CASE
             WHEN $2 = 'pending_carry_over' THEN NOW() + ($4 * INTERVAL '1 day')
             ELSE carry_over_expires_at
           END,
           unserved_at = CASE WHEN $2 = 'unserved' THEN NOW() ELSE unserved_at END,
           terminal_at = CASE WHEN $2 IN ('unserved', 'expired') OR status = 'skipped' THEN NOW() ELSE terminal_at END,
           updated_at = NOW()
       WHERE id = $1`,
      [Number(ticket.id), nextStatus, reasonCode, CARRY_OVER_DAYS]
    );
    if (env.waitTimePredictionCaptureEnabled) {
      await waitTimePredictionRepository.recordOutcome(ticket.id, "censored", { client });
    }
    await client.query(
      `UPDATE queue_ticket_segments
       SET ended_at = COALESCE(ended_at, NOW()),
           segment_outcome = $3,
           outcome_reason = $4
       WHERE ticket_id = $1 AND queue_day_id = $2`,
      [Number(ticket.id), Number(queueDay._id), nextStatus, reasonCode]
    );
    if (bookingStatus) {
      await client.query(
        `UPDATE bookings
         SET status = $2,
             fulfillment_outcome_reason = $3,
             refund_eligible = $4,
             fulfillment_resolved_at = NOW(),
             updated_at = NOW()
         WHERE queue_ticket_id = $1
           AND status NOT IN ('completed', 'canceled', 'reviewed', 'disputed')`,
        [Number(ticket.id), bookingStatus, reasonCode, refundEligible]
      );
    }
    const event = await recordLifecycleEvent(client, queueDay, `ticket_${nextStatus}`, {
      ticketId: ticket.id,
      fromStatus: ticket.status,
      toStatus: nextStatus,
      reasonCode,
      source: "system",
      eventKey: nextStatus === "pending_carry_over"
        ? `ticket:${ticket.id}:queue-day:${queueDay._id}:pending-carry-over`
        : `ticket:${ticket.id}:queue-day:${queueDay._id}:${nextStatus}`
    });
    if (event && nextStatus !== "skipped") {
      await outbox.enqueue({
        idempotencyKey: `${event.eventKey}:customer:web_push`,
        queueEventId: event._id,
        queueDayId: queueDay._id,
        ticketId: ticket.id,
        tenantId: queueDay.tenantId,
        recipientKey: ticket.user_id ? `user:${ticket.user_id}` : `ticket:${ticket.id}`,
        channel: "web_push",
        templateName: `ticket_${nextStatus}`,
        payload: { ticketId: String(ticket.id), reasonCode },
        aggregateVersion: queueDay.version,
        deadlineVersion: queueDay.deadlineVersion
      }, { client });
      if (ticket.user_id) {
        await outbox.enqueue({
          idempotencyKey: `${event.eventKey}:customer:fcm`,
          queueEventId: event._id,
          queueDayId: queueDay._id,
          ticketId: ticket.id,
          tenantId: queueDay.tenantId,
          recipientKey: `user:${ticket.user_id}`,
          channel: "fcm",
          templateName: `ticket_${nextStatus}`,
          payload: { ticketId: String(ticket.id), reasonCode },
          aggregateVersion: queueDay.version,
          deadlineVersion: queueDay.deadlineVersion
        }, { client });
      }
      if (ticket.notify_by_email) {
        await outbox.enqueue({
          idempotencyKey: `${event.eventKey}:customer:email`,
          queueEventId: event._id,
          queueDayId: queueDay._id,
          ticketId: ticket.id,
          tenantId: queueDay.tenantId,
          recipientKey: `ticket:${ticket.id}:email`,
          channel: "email",
          templateName: `ticket_${nextStatus}`,
          payload: { ticketId: String(ticket.id), reasonCode },
          aggregateVersion: queueDay.version,
          deadlineVersion: queueDay.deadlineVersion
        }, { client });
      }
    }
  }
  return counts;
}

async function closeLockedQueueDay(client, tenant, location, queueDay, options = {}) {
  if (queueDay.state === "closed") {
    return { queueDay, outcomes: null, idempotent: true };
  }
  const outcomes = await closeTicketOutcomes(client, queueDay, options);
  const closed = await queueDays.close(queueDay._id, {
    actorUserId: options.actorUserId,
    reason: options.reason || "effective_hours_ended",
    source: options.closeSource || options.source || "system",
    note: options.note,
    expectedVersion: options.expectedVersion
  }, { client });
  if (!closed) {
    throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
  }
  await outbox.obsoleteWarningsForClosedQueueDay(closed._id, { client });
  const event = await recordLifecycleEvent(client, closed, "queue_day_closed", {
    actorUserId: options.actorUserId,
    actorRole: options.actorRole,
    source: options.source || "system",
    reasonCode: options.reason || "effective_hours_ended",
    eventKey: `queue-day:${closed._id}:version:${closed.version}:closed`,
    previousState: eventState(queueDay),
    nextState: eventState(closed),
    note: options.note,
    metadata: { outcomes }
  });
  await enqueueStaffIntent(client, event, closed, "queue_closed", { payload: { outcomes } });
  return { queueDay: closed, outcomes, idempotent: false };
}

async function reconcileDueLockedQueueDay(client, current, now, source, options = {}) {
  const location = (await client.query("SELECT timezone FROM store_locations WHERE id=$1", [current.locationId])).rows[0];
  const hours = await storeLocations.listHoursByLocationId(current.locationId, { client });
  const nextInterval = resolveNextEffectiveStoreInterval({
    now, after: new Date(current.effectiveClosesAt || current.currentClosesAt),
    coveredThrough: new Date(current.currentClosesAt),
    businessDate: current.businessDate, timezone: location?.timezone, hours
  });
  if (!nextInterval) {
    if (options.continuousOnly) return null;
    return closeLockedQueueDay(client, { _id: current.tenantId }, { _id: current.locationId }, current,
      { source, reason: "effective_hours_ended" });
  }
  if ((nextInterval.opensAt <= new Date(current.currentClosesAt) || nextInterval.continuousFromAfter)
    && current.intakeMode === "accepting") {
    const advanced = await queueDays.advanceContinuousInterval(current._id, {
      timezone: nextInterval.timezone,
      effectiveOpensAt: nextInterval.opensAt,
      effectiveClosesAt: nextInterval.closesAt,
      continuousFromAfter: nextInterval.continuousFromAfter,
      expectedVersion: current.version
    }, { client });
    if (!advanced) throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
    await outbox.obsoleteStaleWarnings(advanced._id, advanced.deadlineVersion, { client });
    await recordLifecycleEvent(client, advanced, "queue_day_interval_advanced", {
      source,
      reasonCode: "continuous_store_hours",
      eventKey: `queue-day:${advanced._id}:version:${advanced.version}:interval-advanced`,
      previousState: eventState(current),
      nextState: eventState(advanced)
    });
    return { queueDay: advanced, outcomes: null, idempotent: false, continuous: true };
  }
  if (options.continuousOnly) return null;
  const transitioned = await queueDays.transitionToBreak(current._id, {
    timezone: nextInterval.timezone,
    effectiveOpensAt: nextInterval.opensAt,
    effectiveClosesAt: nextInterval.closesAt,
    expectedVersion: current.version
  }, { client });
  if (!transitioned) throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
  await outbox.obsoleteStaleWarnings(transitioned._id, transitioned.deadlineVersion, { client });
  const event = await recordLifecycleEvent(client, transitioned, "queue_day_break_started", {
    source,
    reasonCode: "store_hours_break",
    eventKey: `queue-day:${transitioned._id}:version:${transitioned.version}:break-started`,
    previousState: eventState(current),
    nextState: eventState(transitioned),
    metadata: { nextWindowOpensAt: nextInterval.opensAt.toISOString() }
  });
  await enqueueStaffIntent(client, event, transitioned, "queue_paused");
  return { queueDay: transitioned, outcomes: null, idempotent: false, break: true };
}

async function reconcileDueQueueDayWithClient(client, tenant, location, queueDay, now) {
  if (!client || queueDay.tenantId !== String(tenant._id) || queueDay.locationId !== String(location._id)) {
    throw stateError("Queue Day scope changed. Refresh and try again.", "QUEUE_SCOPE_CHANGED");
  }
  return reconcileDueLockedQueueDay(client, queueDay, new Date(now), "request_reconciliation");
}

async function closeLatestQueueDay(client, tenant, location, options) {
  const queueDay = await queueDays.findLatestByLocation(tenant._id, location._id, {
    client,
    state: "open",
    forUpdate: true
  });
  if (!queueDay) {
    const latest = await queueDays.findLatestByLocation(tenant._id, location._id, {
      client,
      forUpdate: true
    });
    if (latest?.state === "closed") {
      return { queueDay: latest, outcomes: null, idempotent: true };
    }
    throw stateError("The queue has not been opened.", "QUEUE_DAY_UNOPENED");
  }
  return closeLockedQueueDay(client, tenant, location, queueDay, {
    ...options,
    source: options.source || "vendor",
    closeSource: "manual",
    reason: options.reason || "manual_close"
  });
}

function assertSafeQueueIdentity(value) {
  if (!/^[1-9]\d{0,18}$/u.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw stateError("Queue identity requires reconciliation.", "QUEUE_IDENTITY_INVALID", 400);
  }
}

async function withRequestReconciliationTransaction(tenant, location, callback) {
  assertSafeQueueIdentity(tenant._id);
  assertSafeQueueIdentity(location._id);
  return withQueueDayReconciliationTransaction({ pool: db.pool, tenantId: tenant._id, locationId: location._id }, async client => {
    const branch = (await client.query("SELECT queue_lifecycle_mode FROM store_locations WHERE id=$1 AND tenant_id=$2", [location._id, tenant._id])).rows[0];
    if (branch.queue_lifecycle_mode !== "enforced") {
      throw stateError("Queue lifecycle mode changed. Refresh and try again.", "QUEUE_LIFECYCLE_NOT_ENFORCED");
    }
    const result = await callback(client);
    if (result?.overdue || result?.idempotent === false) {
      await client.query("UPDATE resource_ledger_scopes SET revision=revision+1 WHERE tenant_id=$1 AND location_id=$2", [tenant._id, location._id]);
    }
    return result;
  });
}

// Trusted snapshot reconciliation closes only the currently overdue day.
async function closeQueueDay(tenant, location) {
  return withRequestReconciliationTransaction(tenant, location, async client => {
    const queueDay = await getAuthoritativeQueueDay(tenant._id, location._id, { client, state: "open", forUpdate: true });
    if (!queueDay) return null;
    assertSafeQueueIdentity(queueDay._id);
    const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
    if (queueDay.state !== "open" || new Date(queueDay.currentClosesAt) > now) {
      return { queueDay, outcomes: null, idempotent: true };
    }
    return reconcileDueLockedQueueDay(client, queueDay, new Date(now), "request_reconciliation");
  });
}

async function closeVendorQueueDay(tenant, location, options = {}) {
  return withEnforcedQueueDayTransaction(tenant, location, options,
    (client, currentOptions) => closeLatestQueueDay(client, tenant, location, currentOptions));
}

async function withEnforcedQueueDayTransaction(tenant, location, options, callback, permission = "tenant.queue.operate") {
  if (options.actorUserId == null) throw stateError("Vendor authorization is required.", "QUEUE_AUTHORIZATION_REQUIRED", 403);
  for (const value of [tenant._id, location._id, options.actorUserId]) {
    if (!/^[1-9]\d{0,18}$/u.test(String(value)) || !Number.isSafeInteger(Number(value))) {
      throw stateError("Queue identity requires reconciliation.", "QUEUE_IDENTITY_INVALID", 400);
    }
  }
  return withVendorQueueTransaction({ pool: db.pool, tenant, location,
    actorUserId: String(options.actorUserId), permission, lockTenantActivity: true
  }, async (client, _ledger, actor) => {
    const branch = (await client.query(`SELECT l.queue_lifecycle_mode,l.is_active,t.is_active AS tenant_active
      FROM store_locations l JOIN tenants t ON t.id=l.tenant_id WHERE l.id=$1 AND l.tenant_id=$2`, [location._id, tenant._id])).rows[0];
    if (branch.queue_lifecycle_mode !== "enforced") {
      throw stateError("Queue lifecycle mode changed. Refresh and try again.", "QUEUE_LIFECYCLE_NOT_ENFORCED");
    }
    if (!branch.is_active || !branch.tenant_active) {
      throw stateError("This business or location is inactive.", "QUEUE_SCOPE_INACTIVE");
    }
    const result = await callback(client, { ...options, actorRole: permissions.getTenantRole(actor, tenant._id) });
    if (result?.overdue || result?.idempotent === false) {
      await client.query("UPDATE resource_ledger_scopes SET revision=revision+1 WHERE tenant_id=$1 AND location_id=$2", [tenant._id, location._id]);
    }
    return result;
  });
}

async function extendQueueDay(tenant, location, options = {}) {
  if (!String(options.reason || "").trim()) {
    throw stateError("A reason is required for a Queue Day extension.", "QUEUE_EXTENSION_REASON_REQUIRED", 400);
  }
  return withEnforcedQueueDayTransaction(tenant, location, options, async (client, currentOptions) => {
    options = currentOptions;
    const current = await queueDays.findLatestByLocation(tenant._id, location._id, {
      client,
      state: "open",
      forUpdate: true
    });
    if (!current) {
      throw stateError("There is no open Queue Day to extend.", "QUEUE_DAY_UNOPENED");
    }
    const extended = await queueDays.extendDeadline(current._id, {
      expectedVersion: options.expectedVersion
    }, { client });
    if (!extended) {
      throw stateError(
        "The Queue Day can only be extended during its 15-minute closing warning.",
        "QUEUE_STATE_CHANGED"
      );
    }
    await client.query(
      `INSERT INTO queue_day_extensions (
         queue_day_id, previous_closes_at, new_closes_at, deadline_version,
         actor_user_id, actor_role, reason_code, note
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (queue_day_id, deadline_version) DO NOTHING`,
      [
        Number(extended._id),
        current.currentClosesAt,
        extended.currentClosesAt,
        extended.deadlineVersion,
        options.actorUserId ? Number(options.actorUserId) : null,
        options.actorRole || null,
        String(options.reason).trim(),
        options.note || null
      ]
    );
    await outbox.obsoleteStaleWarnings(extended._id, extended.deadlineVersion, { client });
    const event = await recordLifecycleEvent(client, extended, "queue_day_extended", {
      actorUserId: options.actorUserId,
      actorRole: options.actorRole,
      source: options.source || "vendor",
      reasonCode: String(options.reason).trim(),
      eventKey: `queue-day:${extended._id}:deadline:${extended.deadlineVersion}:extended`,
      previousState: eventState(current),
      nextState: eventState(extended),
      note: options.note
    });
    await enqueueStaffIntent(client, event, extended, "queue_extended");
    return { queueDay: extended, idempotent: false };
  });
}

async function assertCurrentIntakeWindow(client, current, location, now) {
  const effectiveClose = current.effectiveClosesAt && new Date(current.effectiveClosesAt);
  const deadline = new Date(current.currentClosesAt);
  // An operator extension remains authorized after the listed store window
  // closes. A split-hours break has no extended deadline, and cannot use this.
  if (effectiveClose && deadline > effectiveClose && now >= effectiveClose && now < deadline) return;
  const branch = (await client.query("SELECT timezone FROM store_locations WHERE id=$1", [location._id])).rows[0];
  const hours = await storeLocations.listHoursByLocationId(location._id, { client });
  const active = resolveEffectiveStoreInterval({ now: new Date(now), timezone: branch?.timezone, hours });
  // The stored interval is this Queue Day's snapshot. A schedule edit may
  // change the live interval's boundaries while both still contain now.
  if (!active || active.businessDate !== current.businessDate
    || (current.effectiveOpensAt && now < new Date(current.effectiveOpensAt))
    || (effectiveClose && now >= effectiveClose)) {
    throw stateError("Queue intake cannot resume outside the current effective store window.", "QUEUE_OUTSIDE_EFFECTIVE_HOURS");
  }
}

async function setQueueIntake(tenant, location, intakeMode, options = {}) {
  if (!["paused", "accepting"].includes(intakeMode)) throw stateError("Invalid queue intake mode.", "QUEUE_INTAKE_MODE_INVALID", 400);
  const result = await withEnforcedQueueDayTransaction(tenant, location, options, async (client, currentOptions) => {
    options = currentOptions;
    let current = await queueDays.findLatestByLocation(tenant._id, location._id, {
      client,
      state: "open",
      forUpdate: true
    });
    if (!current) {
      throw stateError("The queue has not been opened.", "QUEUE_DAY_UNOPENED");
    }
    const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
    let continued = false;
    if (new Date(current.currentClosesAt) <= now) {
      if (options.expectedVersion != null && current.version !== Number(options.expectedVersion)) {
        throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
      }
      const result = await reconcileDueLockedQueueDay(client, current, new Date(now), "request_reconciliation");
      if (!result.continuous) return { overdue: true, ...result };
      current = result.queueDay;
      continued = true;
    }
    if (intakeMode === "accepting") {
      await assertCurrentIntakeWindow(client, current, location, now);
    }
    if (current.intakeMode === intakeMode) {
      return { queueDay: current, idempotent: !continued };
    }
    const updated = await queueDays.setIntakeMode(
      current._id,
      intakeMode,
      continued ? current.version : options.expectedVersion,
      { client }
    );
    if (!updated) {
      throw stateError("Queue Day state changed. Refresh and try again.", "QUEUE_STATE_CHANGED");
    }
    await recordLifecycleEvent(client, updated, intakeMode === "paused" ? "queue_day_paused" : "queue_day_resumed", {
      actorUserId: options.actorUserId,
      actorRole: options.actorRole,
      source: options.source || "vendor",
      reasonCode: options.reason || (intakeMode === "paused" ? "manual_pause" : "manual_resume"),
      eventKey: `queue-day:${updated._id}:version:${updated.version}:${intakeMode}`,
      previousState: eventState(current),
      nextState: eventState(updated),
      note: options.note
    });
    return { queueDay: updated, idempotent: false };
  });
  if (result?.overdue) {
    if (result.continuous) return result;
    throw result.break
      ? stateError("Queue intake is paused.", "QUEUE_INTAKE_PAUSED")
      : stateError("The Queue Day has closed.", "QUEUE_DAY_OVERDUE");
  }
  return result;
}

async function reopenQueueDay(tenant, location, options = {}) {
  return withEnforcedQueueDayTransaction(tenant, location, options, async (client, currentOptions) => {
    options = currentOptions;
    const current = await queueDays.findLatestByLocation(tenant._id, location._id, {
      client,
      forUpdate: true
    });
    if (!current || current.state !== "closed") {
      throw stateError("There is no closed Queue Day to reopen.", "QUEUE_DAY_UNOPENED");
    }
    const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
    await assertCurrentIntakeWindow(client, current, location, now);
    const reopened = await queueDays.reopen(current._id, {
      actorUserId: options.actorUserId,
      reason: options.reason || "manual_reopen",
      expectedVersion: options.expectedVersion
    }, { client });
    if (!reopened) {
      throw stateError(
        "Only an early manually closed Queue Day may be reopened during its effective hours.",
        "QUEUE_STATE_CHANGED"
      );
    }
    const event = await recordLifecycleEvent(client, reopened, "queue_day_reopened", {
      actorUserId: options.actorUserId,
      actorRole: options.actorRole,
      source: options.source || "vendor",
      reasonCode: options.reason || "manual_reopen",
      eventKey: `queue-day:${reopened._id}:version:${reopened.version}:reopened`,
      previousState: eventState(current),
      nextState: eventState(reopened),
      note: options.note
    });
    await enqueueStaffIntent(client, event, reopened, "queue_reopened");
    return { queueDay: reopened, idempotent: false };
  }, "tenant.queue.reopen");
}

async function emitDueWarnings(options = {}) {
  const candidates = await queueDays.listWarningCandidates(200);
  let emitted = 0;
  for (const candidate of candidates) {
    const transition = await db.withTransaction(async (client) => {
      const locked = await queueDays.findByScope(
        candidate.tenantId,
        candidate.locationId,
        candidate.businessDate,
        { client, forUpdate: true }
      );
      if (!locked || locked.state !== "open") {
        return null;
      }
      const remainingMs = new Date(locked.currentClosesAt).getTime() - Date.now();
      const warningMinutes = remainingMs <= 5 * 60_000 ? 5 : 15;
      const eventKey = `queue-day:${locked._id}:deadline:${locked.deadlineVersion}:warning:${warningMinutes}m`;
      const event = await recordLifecycleEvent(client, locked, "queue_day_closing_warning", {
        source: "system",
        reasonCode: `closing_in_${warningMinutes}_minutes`,
        eventKey,
        deadlineVersion: locked.deadlineVersion,
        metadata: { warningMinutes }
      });
      if (event) {
        await enqueueStaffIntent(
          client,
          event,
          locked,
          warningMinutes === 5 ? "queue_closing_5m" : "queue_closing_15m",
          { expiresAt: locked.currentClosesAt, payload: { warningMinutes } }
        );
        return {
          tenantId: locked.tenantId,
          locationId: locked.locationId,
          transition: warningMinutes === 5 ? "warning_5m" : "warning_15m"
        };
      }
      return null;
    });
    if (transition) {
      emitted += 1;
      await options.onTransition?.(transition);
    }
  }
  return emitted;
}

async function readReconciliationCandidate(queueDayId, skipStale) {
  const safeIdentity = value => /^[1-9]\d{0,18}$/u.test(String(value)) && Number.isSafeInteger(Number(value));
  if (!safeIdentity(queueDayId)) throw stateError("Queue identity requires reconciliation.", "QUEUE_IDENTITY_INVALID", 400);
  const selected = await queueDays.findById(queueDayId);
  if (!selected) {
    if (skipStale) return null;
    throw stateError("Queue Day not found.", "QUEUE_DAY_NOT_FOUND", 404);
  }
  if (![selected.tenantId, selected.locationId].every(safeIdentity)) {
    throw stateError("Queue identity requires reconciliation.", "QUEUE_IDENTITY_INVALID", 400);
  }
  return selected;
}

async function reconcileSelectedQueueDay(queueDayId, source, skipStale = false, onSelected = () => {}) {
  const selected = await readReconciliationCandidate(queueDayId, skipStale);
  if (!selected) return null;
  onSelected(Object.freeze({ tenantId: selected.tenantId, locationId: selected.locationId }));
  return withQueueDayReconciliationTransaction({ pool: db.pool, tenantId: selected.tenantId, locationId: selected.locationId }, async client => {
    const current = await queueDays.findById(queueDayId, { client, forUpdate: true });
    if (current?.tenantId !== selected.tenantId || current?.locationId !== selected.locationId) {
      throw stateError("Queue Day scope changed. Refresh and try again.", "QUEUE_SCOPE_CHANGED");
    }
    if (current.state === "closed") return { queueDay: current, outcomes: null, idempotent: true };
    const branch = (await client.query("SELECT queue_lifecycle_mode,clock_timestamp() AS now FROM store_locations WHERE id=$1", [selected.locationId])).rows[0];
    if (branch.queue_lifecycle_mode !== "enforced" || current.state !== "open" || new Date(current.currentClosesAt) > new Date(branch.now)) {
      if (skipStale) return null;
      throw stateError("Queue Day is not due for enforced reconciliation.", "QUEUE_STATE_CHANGED");
    }
    const result = await reconcileDueLockedQueueDay(client, current, new Date(branch.now), source);
    if (!result.idempotent) {
      await client.query("UPDATE resource_ledger_scopes SET revision=revision+1 WHERE tenant_id=$1 AND location_id=$2", [current.tenantId, current.locationId]);
    }
    return result;
  });
}

function scheduledTransition(result) {
  if (!result || result.idempotent) return null;
  let transition = "closed";
  if (result.break) transition = "break";
  else if (result.continuous) transition = "continued";
  return {
    tenantId: result.queueDay.tenantId,
    locationId: result.queueDay.locationId,
    transition
  };
}

async function reconcileScheduledCandidate(candidateId) {
  let selectedScope = null;
  try {
    const result = await reconcileSelectedQueueDay(candidateId, "scheduled_reconciliation", true,
      scope => { selectedScope = scope; });
    return scheduledTransition(result);
  } catch (error) {
    // Unsafe or moved identities must not be coerced into diagnostic writes.
    if (error.statusCode !== 404 && !["QUEUE_IDENTITY_INVALID", "QUEUE_SCOPE_CHANGED"].includes(error.code)) {
      await recordReconciliationFailure(candidateId, error, selectedScope);
    }
    return null;
  }
}

async function reconcileDueQueueDays(limit = 50, options = {}) {
  const candidateIds = await queueDays.listDueCandidateIds(limit);
  // Chain candidates so branch locks, lifecycle events, and transition hooks
  // keep their existing order without starting competing reconciliations.
  return candidateIds.reduce(async (previousCount, candidateId) => {
    const reconciledCount = await previousCount;
    const transition = await reconcileScheduledCandidate(candidateId);
    if (!transition) return reconciledCount;
    await options.onTransition?.(transition);
    return reconciledCount + 1;
  }, Promise.resolve(0));
}

async function reconcileQueueDayById(queueDayId) {
  return reconcileSelectedQueueDay(queueDayId, "platform_reconciliation_retry");
}

function openAvailabilityReason(intakeMode, phase) {
  if (intakeMode === "paused") return "paused";
  if (phase === "warning") return "closing_soon";
  if (phase === "extended") return "extended";
  if (phase === "overdue") return "reconciling";
  return "accepting";
}

function formatQueueDayStatus(queueDay, location, now = new Date(), options = {}) {
  const phase = getWarningPhase(queueDay, now);
  const state = queueDay?.state || (options.withinEffectiveHours === false ? "closed" : "unopened");
  const intakeMode = state === "open" ? queueDay.intakeMode : null;
  let availabilityReason = "not_opened";
  if (!queueDay && options.withinEffectiveHours === false) availabilityReason = "outside_store_hours";
  if (queueDay && state === "closed") availabilityReason = "closed";
  if (state === "open") availabilityReason = openAvailabilityReason(intakeMode, phase);
  const businessDate = queueDay?.businessDate || options.businessDate
    || new Intl.DateTimeFormat("en-CA", { timeZone: location.timezone }).format(now);
  return {
    id: queueDay?._id || null,
    businessDate,
    state,
    availabilityReason,
    intakeMode,
    autoClosePhase: phase,
    timezone: queueDay?.timezone || location.timezone,
    effectiveOpensAt: queueDay?.effectiveOpensAt || null,
    effectiveClosesAt: queueDay?.effectiveClosesAt || null,
    currentClosesAt: queueDay?.currentClosesAt || null,
    warningStartsAt: queueDay?.currentClosesAt
      ? new Date(new Date(queueDay.currentClosesAt).getTime() - 15 * 60_000).toISOString()
      : null,
    finalWarningStartsAt: queueDay?.currentClosesAt
      ? new Date(new Date(queueDay.currentClosesAt).getTime() - 5 * 60_000).toISOString()
      : null,
    serverNow: now.toISOString(),
    version: queueDay?.version || null,
    deadlineVersion: queueDay?.deadlineVersion || null,
    closeReason: queueDay?.closeReason || null,
    reconciliationError: queueDay?.lastReconciliationError || null,
    reconciliationAttemptCount: queueDay?.reconciliationAttemptCount || 0,
    lastReconciledAt: queueDay?.lastReconciledAt || null,
    isClosed: state !== "open",
    isPaused: intakeMode === "paused",
    queueDateKey: businessDate.replace(/-/g, ""),
    closedAt: queueDay?.closedAt || null,
    reopenedAt: queueDay?.lastReopenedAt || null,
    closureReason: queueDay?.closeReason || null,
    pausedAt: null,
    resumedAt: null,
    pauseReason: null,
    pauseMode: null
  };
}

module.exports = {
  CARRY_OVER_DAYS,
  assertIntakeOpen,
  closeLockedQueueDay,
  closeQueueDay,
  closeVendorQueueDay,
  emitDueWarnings,
  expirePendingCarryOvers,
  extendQueueDay,
  formatQueueDayStatus,
  getAuthoritativeQueueDay,
  getQueueDayForSnapshot,
  openQueueDay,
  recordShadowComparison,
  reconcileDueQueueDays,
  reconcileDueQueueDayWithClient,
  reconcileQueueDayById,
  reopenQueueDay,
  setQueueIntake
};

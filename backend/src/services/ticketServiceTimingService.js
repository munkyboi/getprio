const { requiresGuestServiceStart } = require("./guestQueueServicePolicy");
const db = require("../config/db");
const tickets = require("../repositories/tickets");
const timing = require("../repositories/serviceTiming");
const bookings = require("../repositories/bookings");
const events = require("../repositories/queueEvents");
const queue = require("./queueService");
const automation = require("./queueAutomationHelpers");
const notificationService = require("./notificationService");
const pushNotificationService = require("./pushNotificationService");
const developerWebhookService = require("./developerWebhookService");
const { withVendorQueueTransaction } = require("./vendorQueueTransactionService");
const resources = require("./serviceResourceSessionService");
const {assertLegacyTicket}=require('./queuePlanBoundary');

function reject(message, statusCode = 409) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

async function recordEvent(client, ticket, eventType, options, previousStatus) {
  const event = await events.createQueueEvent({
    ticketId: ticket._id, tenantId: ticket.tenantId, locationId: ticket.locationId,
    queueDateKey: ticket.dateKey, eventType, fromStatus: previousStatus, toStatus: ticket.status,
    actorUserId: options.actorUserId, actorRole: "vendor", source: "vendor",
    metadata: { serviceStartedAt: ticket.serviceStartedAt, serviceEndedAt: ticket.serviceEndedAt,
      serviceOutcome: ticket.serviceOutcome }
  }, { client });
  await developerWebhookService.enqueueQueueEvent({ event, ticket }, { client });
}

async function startService(current, branch, options, client, ledger, state) {
  if (current.serviceStartedAt && !current.serviceEndedAt) {
    resources.assertStarted(state);
    return false;
  }
  if (current.serviceEndedAt) reject("This ticket already has a finished service record. Issue a new ticket for another service.");
  if (!branch.service_timing_enabled && ![2,3,4].includes(state.contractVersion)
    && !requiresGuestServiceStart(current, branch.queue_type)) reject("Service timing is not enabled for this location.");
  if (current.status !== "called") reject("Call the ticket before starting service.");
  if (!current.customerConfirmedAt && current.joinChannel !== "vendor") reject("Confirm the ticket before starting service.");
  const allocationId = await resources.allocate(ledger, current, state);
  await timing.start(current, options.actorUserId, client, allocationId);
  return true;
}

async function endService(current, outcome, options, client, ledger, state) {
  if (!current.serviceStartedAt) reject("Start service before recording its outcome.");
  if (current.serviceEndedAt) {
    if (current.serviceOutcome !== outcome) reject("This service already has a different recorded outcome.");
    resources.assertFinished(state, outcome);
    return false;
  }
  if (["waiting", "pending_carry_over"].includes(current.status)) reject("Refresh the queue before resolving this service record.");
  const allocationId = await resources.release(ledger, current, state, outcome, options.reason);
  await timing.finish(current, outcome, options.actorUserId, client, allocationId);
  return true;
}

async function resolveCalledTicket(client, current, updated, options) {
  if (current.status !== "called" || updated.status === "called") return undefined;
  if (updated.status === "served") {
    await bookings.updateBookingByQueueTicketId(updated._id, {
      status: "completed", fulfillmentOutcomeReason: "ticket_served", refundEligible: false,
      fulfillmentResolvedAt: updated.serviceEndedAt
    }, { client });
  }
  const eventType = updated.status === "served" ? "ticket_served" : "ticket_unserved";
  await recordEvent(client, updated, eventType, options, current.status);
  return updated.status;
}

async function recordTicketService(tenant, ticketId, action, options) {
  if (!/^[1-9]\d*$/u.test(String(ticketId)) || !Number.isSafeInteger(Number(ticketId))) reject("Ticket not found.", 404);
  const eventTypes = { start: "service_started", complete: "service_completed", interrupt: "service_interrupted" };
  if (!Object.prototype.hasOwnProperty.call(eventTypes, action)) reject("Unknown service action.", 400);
  require("./queueCounterBinding").validate(options);
  const location = options.location;
  if (!location) reject("Location not found.", 404);
  const { ticket, resolvedQueueStatus, changed } = await withVendorQueueTransaction({
    pool: db.pool, tenant, location, actorUserId: options.actorUserId, lockTenantActivity: action === "start"
  }, async(client,ledger) => {
    const current=await tickets.findTicketByIdForUpdate(ticketId,{client});
    if(current&&String(current.tenantId)===String(tenant._id)&&String(current.locationId)===String(location._id))await assertLegacyTicket(client,current);
    if(Object.hasOwn(options,"expectedCounterId"))await require("./queueCounterBinding").assert(client,{tenantId:String(tenant._id),locationId:String(location._id)},current,options);
    return applyTicketService(client,ledger,tenant,ticketId,action,options);
  });
  if (changed) {
    await pushNotificationService.notifyCustomerQueueUpdate({ tenant, ticket, action: eventTypes[action] })
      .catch((error) => console.warn("[service-timing-push-skipped]", error.message));
  }
  if (resolvedQueueStatus) {
    await automation.maybeAutoResumeQueueDay(tenant, { location, queueDateKey: ticket.dateKey });
    await notificationService.notifyJourneyLifecycle({ ticket, tenant,
      slot: resolvedQueueStatus === "served" ? "final" : "exception", action: resolvedQueueStatus });
    await automation.maybeNotifyUpcomingTickets(tenant, { location });
  }
  return { ticket, snapshot: await queue.publishSnapshot(tenant, { location }) };
}

// Reuses the exact timing/event transaction for revision-guarded v2 commands.
async function applyTicketService(client,ledger,tenant,ticketId,action,options) {
    const location=options.location;
    const eventTypes={start:'service_started',complete:'service_completed',interrupt:'service_interrupted'};
    if(!Object.hasOwn(eventTypes,action))reject('Unknown service action.',400);
    const branch = await client.query(`SELECT l.service_timing_enabled,l.is_active,t.is_active AS tenant_active,l.queue_type
      FROM store_locations l JOIN tenants t ON t.id=l.tenant_id WHERE l.id=$1 AND l.tenant_id=$2`, [location._id, tenant._id]);
    if (!branch.rows[0]) reject("Location not found.", 404);
    const current = await tickets.findTicketByIdForUpdate(ticketId, { client });
    if (!current || String(current.tenantId) !== String(tenant._id)
      || String(current.locationId) !== String(location._id)) reject("Ticket not found.", 404);
    if (action === "start" && (!branch.rows[0].is_active || !branch.rows[0].tenant_active)) reject("This business or location is inactive.");
    const state = await resources.readState(client, current);
    const changed = action === "start"
      ? await startService(current, branch.rows[0], options, client, ledger, state)
      : await endService(current, action === "complete" ? "completed" : "interrupted", options, client, ledger, state);
    if (!changed) return { ticket: current };
    const updated = await tickets.findTicketById(ticketId, { client });
    await recordEvent(client, updated, eventTypes[action], options, current.status);
    await client.query("UPDATE resource_ledger_scopes SET revision=revision+1 WHERE tenant_id=$1 AND location_id=$2", [tenant._id, location._id]);
    return { ticket: updated, changed: true, resolvedQueueStatus: await resolveCalledTicket(client, current, updated, options) };
}

// Named plans resolve their exact child allocations before recording the one
// parent lifecycle event. This adapter never allocates or releases resources.
async function applySelectionTiming(client,tenant,ticketId,action,options,allocationId) {
  if (!['start','complete'].includes(action)) reject('Unsupported parent selection outcome.',400);
  const location=options.location;
  const current=await tickets.findTicketByIdForUpdate(ticketId,{client});
  if (!current || String(current.tenantId)!==String(tenant._id) || String(current.locationId)!==String(location._id)) reject('Ticket not found.',404);
  const plan=(await client.query('SELECT contract_version FROM ticket_service_plans WHERE ticket_id=$1 AND tenant_id=$2 AND location_id=$3 FOR UPDATE',[ticketId,tenant._id,location._id])).rows[0];
  if (![3,4].includes(plan?.contract_version)) reject('A resource selection plan is required.');
  if (action==='start') {
    if (current.serviceStartedAt) return {ticket:current,changed:false};
    const branch=(await client.query(`SELECT l.service_timing_enabled,l.is_active,t.is_active AS tenant_active FROM store_locations l
      JOIN tenants t ON t.id=l.tenant_id WHERE l.id=$1 AND l.tenant_id=$2`,[location._id,tenant._id])).rows[0];
    if (!branch?.is_active || !branch.tenant_active || current.status!=='called') reject('This branch is not accepting service starts.');
    await timing.start(current,options.actorUserId,client,allocationId);
  } else {
    if (current.serviceEndedAt) return {ticket:current,changed:false};
    if (!current.serviceStartedAt) reject('Start service before completing it.');
    const incomplete=(await client.query(`SELECT 1 FROM queue_child_attempts WHERE ticket_id=$1 AND is_current AND state<>'completed'
      UNION ALL SELECT 1 FROM resource_allocations WHERE ticket_id=$1 AND released_at IS NULL LIMIT 1`,[ticketId])).rows.length;
    if (incomplete) reject('Every required child must complete before finishing the parent.');
    await timing.finish(current,'completed',options.actorUserId,client,allocationId);
  }
  const updated=await tickets.findTicketById(ticketId,{client});
  await recordEvent(client,updated,action==='start'?'service_started':'service_completed',options,current.status);
  return {ticket:updated,changed:true,resolvedQueueStatus:await resolveCalledTicket(client,current,updated,options)};
}

module.exports = { recordTicketService,applyTicketService,applySelectionTiming };

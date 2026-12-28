// Explicit display allowlist: adding vendor/internal fields to a snapshot must
// never silently expose them on a board or customer tracking response.
function displayTicket(ticket) {
  if (!ticket) return null;
  return { id: ticket.id, ticketNumber: ticket.ticketNumber, position: ticket.position,
    status: ticket.status, calledAt: ticket.calledAt, serviceCounterId: ticket.serviceCounterId,
    serviceCounterName: ticket.serviceCounterName, serviceCounterSlug: ticket.serviceCounterSlug };
}
function queueMetadata(snapshot) {
  const { monitorUrl: _tenantBoardUrl, ...tenant } = snapshot.tenant || {};
  const { monitorUrl: _locationBoardUrl, ...location } = snapshot.location || {};
  return { tenant, location: snapshot.location ? location : null,
    publicBoardTheme: snapshot.publicBoardTheme, businessProfileTheme: snapshot.businessProfileTheme,
    queueDay: snapshot.queueDay, queueIntake: snapshot.queueIntake,
    emailQuotaPolicy: snapshot.emailQuotaPolicy,
    stats: { ...snapshot.stats, currentTicketNumber: null },
    activeResourceService: {
      activeCount: Number.isSafeInteger(snapshot.activeResourceService?.activeCount) && snapshot.activeResourceService.activeCount >= 0
        ? snapshot.activeResourceService.activeCount : 0,
      requestLabel: typeof snapshot.activeResourceService?.requestLabel === "string"
        ? snapshot.activeResourceService.requestLabel : null
    },
    usage: {}, current: null, calledTickets: [], nextUp: [], overflow: [], recovery: [], history: [], focusTicket: null };
}
function boardSnapshot(snapshot) {
  return { ...queueMetadata(snapshot), current: displayTicket(snapshot.current),
    calledTickets: (snapshot.calledTickets || []).map(displayTicket),
    counterDispatch: (snapshot.counterDispatch || []).map((lane) => ({ serviceCounterId: lane.serviceCounterId, counterSlug: lane.counterSlug, counterName: lane.counterName })),
    nextUp: (snapshot.nextUp || []).map(displayTicket) };
}
function currentDisplayNumber(snapshot, location) {
  const ticketNumber = snapshot.stats?.currentTicketNumber;
  if (location?.isActive === true
    && location._id != null && snapshot.location?.id === String(location._id)
    && typeof ticketNumber === "string" && ticketNumber) {
    return ticketNumber;
  }
  return null;
}
function discoverySnapshot(snapshot, location) {
  const metadata = queueMetadata(snapshot);
  if (location?.queueBoardPublic === true) metadata.stats.currentTicketNumber = currentDisplayNumber(snapshot, location);
  return metadata;
}
function trackingSnapshot(snapshot, location) {
  return { ...discoverySnapshot(snapshot, location), focusTicket: snapshot.focusTicket };
}
function ownedTicketTrackingSnapshot(snapshot, location, ticket, user) {
  const tracking = trackingSnapshot(snapshot, location);
  if (Array.isArray(user?.roles) && user.roles.includes("customer")
    && user._id && ticket?.userId && String(ticket.userId) === String(user._id)
    && (ticket.status === "waiting" || ticket.status === "called")
    && !ticket.serviceEndedAt && !ticket.serviceOutcome && !ticket.terminalAt
    && ticket._id != null && snapshot.focusTicket?.id === String(ticket._id)
    && location?.tenantId != null && snapshot.tenant?.id === String(location.tenantId)
    && String(ticket.tenantId) === String(location.tenantId)
    && location._id != null && String(ticket.locationId) === String(location._id)) {
    tracking.stats.currentTicketNumber = currentDisplayNumber(snapshot, location);
  }
  return tracking;
}
module.exports = { displayTicket, queueMetadata, boardSnapshot, discoverySnapshot, trackingSnapshot, ownedTicketTrackingSnapshot };

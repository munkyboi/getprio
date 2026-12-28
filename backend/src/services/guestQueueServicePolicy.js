// Scanning and entering the validated arrival code share the same recorded
// confirmation. Either is sufficient for an unlinked self-service ticket.
function requiresGuestServiceStart(ticket, queueType) {
  return (ticket?.queueExecutionType || queueType || "simple") === "simple"
    && Boolean(ticket?.customerConfirmedAt)
    && ticket.userId === null
    && !ticket.developerProjectId
    && ticket.servicePriorityBand !== "checked_in_booking"
    && !ticket.linkedBookingReference
    && ["online", "qr"].includes(ticket.joinChannel);
}

module.exports = { requiresGuestServiceStart };

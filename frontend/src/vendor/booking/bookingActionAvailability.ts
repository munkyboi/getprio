import type { VendorBookingSummary } from '@shared';

/** Presentation only; booking mutations remain authorized by the server. */
export function bookingActionAvailability(booking: VendorBookingSummary, canAdmin: boolean) {
  const active = ['pending', 'confirmed', 'rescheduled'].includes(booking.status)
    && !booking.checkedInAt && !booking.linkedTicket && !booking.noShowAt && !booking.expiredAt;
  const paymentVerified = booking.paymentStatus === 'paid' || Boolean(booking.paymentVerifiedAt);
  const paymentGate = Boolean(booking.serviceManualPaymentRequired && !paymentVerified);
  return {
    canCancel: canAdmin && active,
    canReschedule: canAdmin && active && !paymentGate,
    canConfirm: canAdmin && active && booking.status === 'pending' && !paymentGate && booking.paymentStatus !== 'pending',
    canReviewPayment: canAdmin && active && Boolean(booking.paymentProof) && booking.paymentStatus === 'pending' && ['pending', 'rescheduled'].includes(booking.status),
  };
}

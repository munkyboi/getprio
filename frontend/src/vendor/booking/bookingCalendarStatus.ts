export type BookingCalendarTone = 'success' | 'warning' | 'info' | 'destructive' | 'secondary';
export interface BookingCalendarStatusInput { status: string; expiredAt?: string | Date | null; noShowAt?: string | Date | null }

/** Match the booking table's semantic badge mapping, keeping the status readable in every view. */
export function bookingCalendarStatus(booking: BookingCalendarStatusInput): { tone: BookingCalendarTone; label: string } {
  if (booking.expiredAt) return { tone: 'destructive', label: 'expired' };
  if (booking.noShowAt) return { tone: 'destructive', label: 'no-show' };
  const label = booking.status || 'unknown';
  switch (booking.status) {
    case 'confirmed': return { tone: 'success', label };
    case 'pending':
    case 'disputed': return { tone: 'warning', label };
    case 'rescheduled': return { tone: 'info', label };
    case 'canceled':
    case 'missed':
    case 'unfulfilled': return { tone: 'destructive', label };
    default: return { tone: 'secondary', label };
  }
}

import type { VendorBookingSummary, VendorBookingsResponse } from "@shared";

/** Never present a partially loaded or changing page set as a complete calendar. */
export async function loadBookingCalendarPages(fetchPage: (page: number) => Promise<VendorBookingsResponse>): Promise<VendorBookingSummary[]> {
  const all: VendorBookingSummary[] = [];
  const seen = new Set<string>();
  let pages = 1;
  let total = -1;
  for (let page = 1; page <= pages; page += 1) {
    const result = await fetchPage(page);
    if (!result.pagination || !Array.isArray(result.bookings) || result.pagination.page !== page || !Number.isSafeInteger(result.pagination.totalPages) || !Number.isSafeInteger(result.pagination.totalItems) || result.pagination.totalPages < 1 || result.pagination.totalItems < 0 || result.pagination.totalPages > 100) {
      throw new Error("The calendar could not load all bookings. Narrow the date range and try again.");
    }
    if (page === 1) { pages = result.pagination.totalPages; total = result.pagination.totalItems; }
    if (result.pagination.totalPages !== pages || result.pagination.totalItems !== total) throw new Error("Bookings changed while the calendar was loading. Please refresh.");
    for (const booking of result.bookings) {
      if (seen.has(booking.id)) throw new Error("Bookings changed while the calendar was loading. Please refresh.");
      seen.add(booking.id); all.push(booking);
    }
  }
  if (all.length !== total) throw new Error("The calendar could not load all bookings. Please refresh.");
  return all;
}

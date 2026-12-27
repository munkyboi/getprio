export type BookingTableFilters = {
  statuses: string[]; paymentStatuses: string[]; checkedIn?: boolean; hasReceipt?: boolean;
  sort: 'schedule' | 'customer' | 'reference'; direction: 'asc' | 'desc';
};
export const defaultBookingTableFilters: BookingTableFilters = { statuses: [], paymentStatuses: [], sort: 'schedule', direction: 'asc' };
const statuses = ['pending','confirmed','rescheduled','completed','canceled','disputed','reviewed','unfulfilled','missed','expired'];
const payments = ['unpaid','pending','paid','failed','refunded'];
export function readBookingTableFilters(search: string): BookingTableFilters {
  const p = new URLSearchParams(search);
  const list = (key: string, allowed: string[]) => [...new Set((p.get(key) || '').split(',').filter(x => allowed.includes(x)))];
  const bool = (key: string) => p.get(key) === 'true' ? true : p.get(key) === 'false' ? false : undefined;
  const sort = p.get('bookingSort');
  return { statuses: list('bookingStatuses', statuses), paymentStatuses: list('bookingPaymentStatuses', payments), checkedIn: bool('bookingCheckedIn'), hasReceipt: bool('bookingReceipt'), sort: sort === 'customer' || sort === 'reference' ? sort : 'schedule', direction: p.get('bookingDirection') === 'desc' ? 'desc' : 'asc' };
}
export function writeBookingTableFilters(search: string, value: BookingTableFilters): string {
  const p = new URLSearchParams(search);
  p.set("bookingTableState", "1");
  const values: Record<string, string | undefined> = { bookingStatuses: value.statuses.join(',') || undefined, bookingPaymentStatuses: value.paymentStatuses.join(',') || undefined, bookingCheckedIn: value.checkedIn === undefined ? undefined : String(value.checkedIn), bookingReceipt: value.hasReceipt === undefined ? undefined : String(value.hasReceipt), bookingSort: value.sort === 'schedule' ? undefined : value.sort, bookingDirection: value.direction === 'asc' ? undefined : value.direction };
  Object.entries(values).forEach(([key,v]) => v === undefined ? p.delete(key) : p.set(key,v));
  const result = p.toString(); return result ? `?${result}` : '';
}

/** Recognized filter tokens become structured state; unknown text stays searchable. */
export function parseBookingQuery(query: string, current: BookingTableFilters): { search: string; filters: BookingTableFilters } {
  const next: BookingTableFilters = { ...current, statuses: [...current.statuses], paymentStatuses: [...current.paymentStatuses] };
  const words: string[] = [];
  for (const word of query.trim().split(/\s+/).filter(Boolean)) {
    const match = /^(status|payment|checked-in|receipt):(.+)$/i.exec(word);
    if (!match) { words.push(word); continue; }
    const key = match[1].toLowerCase(), raw = match[2].toLowerCase();
    const values = raw.split(',');
    if (key === 'status' && values.every(value => statuses.includes(value))) next.statuses = [...new Set([...next.statuses, ...values])];
    else if (key === 'payment' && values.every(value => payments.includes(value))) next.paymentStatuses = [...new Set([...next.paymentStatuses, ...values])];
    else if ((key === 'checked-in' || key === 'receipt') && (raw === 'yes' || raw === 'no')) next[key === 'checked-in' ? 'checkedIn' : 'hasReceipt'] = raw === 'yes';
    else words.push(word);
  }
  return { search: words.join(' '), filters: next };
}

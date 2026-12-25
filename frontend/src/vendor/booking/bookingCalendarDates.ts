export type CalendarMode = "month" | "week";

/** Calendar arithmetic uses UTC as a date-only container, never as a booking timezone. */
export function calendarDate(value: string): Date {
  const date = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Error("Invalid calendar date");
  return date;
}
export function dateKey(date: Date): string { return date.toISOString().slice(0, 10); }
export function addCalendarDays(value: string, days: number): string {
  const date = calendarDate(value); date.setUTCDate(date.getUTCDate() + days); return dateKey(date);
}
export function dateInTimeZone(value: string | Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(value));
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
export function calendarRange(anchor: string, mode: CalendarMode): { from: string; to: string; days: string[] } {
  const date = calendarDate(anchor);
  if (mode === "month") date.setUTCDate(1);
  const start = addCalendarDays(dateKey(date), -date.getUTCDay());
  const length = mode === "month" ? 42 : 7;
  const days = Array.from({ length }, (_, index) => addCalendarDays(start, index));
  return { from: days[0], to: days[days.length - 1], days };
}
export function moveCalendar(anchor: string, mode: CalendarMode, direction: number): string {
  if (mode === "week") return addCalendarDays(anchor, direction * 7);
  const date = calendarDate(anchor); date.setUTCDate(1); date.setUTCMonth(date.getUTCMonth() + direction); return dateKey(date);
}
export function intersectCalendarRange(from: string, to: string, filterFrom: string | null, filterTo: string | null) {
  const start = filterFrom && filterFrom > from ? filterFrom : from;
  const end = filterTo && filterTo < to ? filterTo : to;
  return start <= end ? [start, end] as [string, string] : null;
}

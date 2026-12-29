import { endOfDay, startOfDay } from "date-fns";
import type { TicketStatus } from "@shared";
import { toDate, type DateInput } from "../utils/dates";
import { DEFAULT_TIMEZONE } from "../../../shared/timezones";
import { addCalendarDays, dateInTimeZone } from "./booking/bookingCalendarDates";

export type RecordsDateRange = [Date | null, Date | null];
export type HistoryPeriod = "all" | "today" | "week" | "month" | "quarter" | "year";

const periods: ReadonlyArray<{ value: HistoryPeriod; label: string; days: number }> = [
  { value: "all", label: "All available history", days: 0 },
  { value: "today", label: "Today", days: 1 },
  { value: "week", label: "1 Week", days: 7 },
  { value: "month", label: "1 Month", days: 30 },
  { value: "quarter", label: "3 Months", days: 90 },
  { value: "year", label: "1 Year", days: 365 }
];

export const HISTORY_FILTER_STATUSES: readonly TicketStatus[] = ["served", "skipped", "cancelled", "unserved", "expired"];
export const CLIENT_FILTER_STATUSES: readonly TicketStatus[] = ["waiting", "called", "pending_carry_over", ...HISTORY_FILTER_STATUSES];

export function recordStatusLabel(status: TicketStatus): string {
  return status.charAt(0).toUpperCase() + status.slice(1).replaceAll("_", " ");
}

export function getHistoryPeriodOptions(historyDays?: number) {
  return periods.filter(option => option.days <= (historyDays ?? 0));
}

export function clientVisitRangePredicate([from, to]: RecordsDateRange) {
  if (!from && !to) return () => true;
  const lower = from ? startOfDay(from).getTime() : -Infinity;
  const upper = to ? endOfDay(to).getTime() : Infinity;
  return (value: DateInput) => {
    const date = toDate(value);
    return Boolean(date && date.getTime() >= lower && date.getTime() <= upper);
  };
}

export function historyActivityPeriodPredicate(period: HistoryPeriod, timezone: string, now = new Date()) {
  if (period === "all") return () => true;
  const days = periods.find(option => option.value === period)?.days ?? 1;
  let timeZone = timezone;
  let today: string;
  try {
    today = dateInTimeZone(now, timeZone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    timeZone = DEFAULT_TIMEZONE;
    today = dateInTimeZone(now, timeZone);
  }
  const first = addCalendarDays(today, 1 - days);
  return (value: DateInput) => {
    const date = toDate(value);
    if (!date) return false;
    const day = dateInTimeZone(date, timeZone);
    return day >= first && day <= today;
  };
}

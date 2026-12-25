export const bookingStatuses = ["all", "pending", "confirmed", "rescheduled", "completed", "canceled", "expired", "missed"] as const;

export type BookingListStatus = typeof bookingStatuses[number];

export type BookingListRouteState = {
  search: string;
  status: BookingListStatus;
  hideNonActive: boolean;
  from: Date | null;
  to: Date | null;
  page: number;
  view?: "table" | "calendar";
  calendarView?: "month" | "week" | "day" | "agenda";
  calendarDate?: string | null;
};

function parseLocalDate(value: string | null): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) || formatLocalDate(date) !== value ? null : date;
}

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function readBookingListRoute(search: string): BookingListRouteState {
  const params = new URLSearchParams(search);
  const statusParam = params.get("bookingStatus");
  const pageParam = Number(params.get("bookingPage"));
  const calendarView = params.get("bookingCalendarView");
  const calendarDate = params.get("bookingCalendarDate");
  return {
    search: params.get("bookingSearch") || "",
    status: bookingStatuses.find((status) => status === statusParam) || "all",
    hideNonActive: params.get("bookingActiveOnly") === "1",
    from: parseLocalDate(params.get("bookingFrom")),
    to: parseLocalDate(params.get("bookingTo")),
    page: Number.isSafeInteger(pageParam) && pageParam > 0 ? pageParam : 1,
    view: params.get("bookingView") === "calendar" ? "calendar" : "table",
    calendarView: calendarView === "week" || calendarView === "day" || calendarView === "agenda" ? calendarView : "month",
    calendarDate: parseLocalDate(calendarDate) ? calendarDate : null,
  };
}

export function writeBookingListRoute(search: string, state: BookingListRouteState): string {
  const params = new URLSearchParams(search);
  const values: Record<string, string | null> = {
    bookingSearch: state.search || null,
    bookingStatus: state.status === "all" ? null : state.status,
    bookingActiveOnly: state.hideNonActive ? "1" : null,
    bookingFrom: state.from ? formatLocalDate(state.from) : null,
    bookingTo: state.to ? formatLocalDate(state.to) : null,
    bookingPage: state.page > 1 ? String(state.page) : null,
    bookingView: state.view === "calendar" ? "calendar" : null,
    bookingCalendarView: state.view === "calendar" && state.calendarView && state.calendarView !== "month" ? state.calendarView : null,
    bookingCalendarDate: state.view === "calendar" && state.calendarDate && parseLocalDate(state.calendarDate) ? state.calendarDate : null,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === null) params.delete(key);
    else params.set(key, value);
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

/** Update the current entry without remounting the keyed Vendor dashboard. */
export function replaceBookingListRouteInHistory(location: Pick<Location, "pathname" | "search" | "hash">, history: Pick<History, "state" | "replaceState">, state: BookingListRouteState): void {
  const search = writeBookingListRoute(location.search, state);
  if (search !== location.search) history.replaceState(history.state, "", `${location.pathname}${search}${location.hash}`);
}

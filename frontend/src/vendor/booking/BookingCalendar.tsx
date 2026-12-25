import { cloneElement, isValidElement, useMemo, useState, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import moment from "moment-timezone";
import { type ToolbarProps, type View, Views } from "react-big-calendar";
import type { VendorBookingSummary } from "@shared";
import { getBookings } from "../../api/vendorDashboardBookings";
import { withQueueReadCooldown } from "../queueReadRequest";
import { Button } from "../components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group";
import ShadcnBigCalendar from "../components/shadcn-big-calendar/shadcn-big-calendar";
import { loadBookingCalendarPages } from "./bookingCalendarData";
import { dateInTimeZone, intersectCalendarRange } from "./bookingCalendarDates";
import { bookingLocalizer, rangeFor } from "./bookingCalendarLocalizer";
import "./bookingCalendar.css";

type Props = {
  token: string; tenantSlug: string; locationSlug: string; timeZone: string;
  search: string; status: string; filterFrom: string | null; filterTo: string | null;
  onOpen: (bookingId: string) => void;
  initialView?: View; initialDate?: string; onCalendarStateChange?: (view: View, date: string) => void;
};
type BookingEvent = { title: string; start: Date; end: Date; booking: VendorBookingSummary };

function CalendarToolbar({ label, onNavigate, onView, view }: ToolbarProps<BookingEvent>) {
  return <div className="booking-calendar-toolbar">
    <div className="booking-calendar-navigation">
      <Button type="button" variant="outline" aria-label="Previous date range" onClick={() => onNavigate("PREV")}>Previous</Button>
      <Button type="button" variant="outline" onClick={() => onNavigate("TODAY")}>Today</Button>
      <Button type="button" variant="outline" aria-label="Next date range" onClick={() => onNavigate("NEXT")}>Next</Button>
    </div>
    <strong aria-live="polite">{label}</strong>
    <ToggleGroup value={[view]} onValueChange={values => { const next = values[0] as View | undefined; if (next) onView(next); }} aria-label="Calendar view">
      <ToggleGroupItem value="month">Month</ToggleGroupItem><ToggleGroupItem value="week">Week</ToggleGroupItem><ToggleGroupItem value="day">Day</ToggleGroupItem><ToggleGroupItem value="agenda">Agenda</ToggleGroupItem>
    </ToggleGroup>
  </div>;
}

export function BookingCalendar({ token, tenantSlug, locationSlug, timeZone, search, status, filterFrom, filterTo, onOpen, initialView, initialDate, onCalendarStateChange }: Props) {
  const [view, setView] = useState<View>(initialView || Views.MONTH);
  const [date, setDate] = useState(() => initialDate ? moment.tz(`${initialDate} 12:00`, "YYYY-MM-DD HH:mm", timeZone).toDate() : new Date());
  const localizer = useMemo(() => bookingLocalizer(timeZone), [timeZone]);
  const [from, to] = rangeFor(date, view, timeZone);
  const range = intersectCalendarRange(from, to, filterFrom, filterTo);
  const query = useQuery({
    queryKey: ["vendor-booking-calendar", token, tenantSlug, locationSlug, search, status, range?.[0], range?.[1]],
    enabled: Boolean(range), retry: false, staleTime: Infinity,
    queryFn: ({ signal }) => loadBookingCalendarPages(page => withQueueReadCooldown(() => getBookings(token, tenantSlug, locationSlug, page, search, status, range!, { pageSize: 100, signal, overlapDates: true }))),
  });
  const events = useMemo<BookingEvent[]>(() => (query.data || []).map(booking => ({
    title: `${booking.customerName || "Customer"} · ${booking.serviceName} · ${booking.expiredAt ? "expired" : booking.status}`,
    start: new Date(booking.scheduledStartAt), end: new Date(booking.scheduledEndAt), booking,
  })), [query.data]);
  return <section className="booking-calendar" aria-label="Booking calendar">
    <p className="ops-muted">Times shown in {timeZone}. Select a booking to view its details and actions.</p>
    {query.isSuccess && query.isStale ? <p role="status">Bookings may have changed. Select Refresh bookings for the latest.</p> : null}
    {!range ? <p role="status">No dates in this calendar range match the selected date filter.</p> : null}
    {range && query.isPending ? <p role="status">Loading bookings…</p> : null}
    {range && query.isError ? <div role="alert"><p>Could not load all bookings for this calendar. Try again.</p><Button type="button" variant="outline" onClick={() => void query.refetch()}>Retry calendar</Button></div> : null}
    <p className="booking-calendar-scroll-hint ops-muted">Scroll horizontally to see the full calendar.</p>
    <div className="booking-calendar-surface" role="region" aria-label="Calendar schedule" tabIndex={0} aria-busy={query.isFetching}>
      <ShadcnBigCalendar<BookingEvent> localizer={localizer} events={range && query.isSuccess ? events : []} date={date} view={view} views={[Views.MONTH, Views.WEEK, Views.DAY, Views.AGENDA]} length={30}
        onNavigate={next => { setDate(next); onCalendarStateChange?.(view, dateInTimeZone(next, timeZone)); }}
        onView={next => { setView(next); onCalendarStateChange?.(next, dateInTimeZone(date, timeZone)); }}
        onSelectEvent={event => onOpen(event.booking.id)}
        components={{ toolbar: CalendarToolbar,
          eventWrapper: ({ event, ...props }) => { const children = (props as { children?: ReactNode }).children; return isValidElement(children) ? cloneElement(children as ReactElement<HTMLAttributes<HTMLElement>>, {
            role: "button", tabIndex: 0, "aria-label": `View ${event.title}`,
            onKeyDown: e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(event.booking.id); } },
          }) : null; },
          agenda: { event: ({ event }) => <button type="button" className="booking-calendar-event-button" onClick={e => { e.stopPropagation(); onOpen(event.booking.id); }} aria-label={`View ${event.title}`}>{event.title}</button> },
        }} eventPropGetter={() => ({ className: "event-variant-primary" })} popup showMultiDayTimes />
    </div>
    {range && query.isSuccess && !events.length ? <p role="status">No bookings in this date range.</p> : null}
  </section>;
}

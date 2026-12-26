import { cloneElement, isValidElement, useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactElement, type ReactNode, type RefAttributes } from "react";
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
import { bookingLocalizer, dayHasOffsetChange, formatOffsetTime, rangeFor, weekHasOffsetChange } from "./bookingCalendarLocalizer";
import { bookingCalendarStatus } from "./bookingCalendarStatus";
import "./bookingCalendar.css";

type Props = {
  token: string; tenantSlug: string; locationSlug: string; timeZone: string;
  search: string; status: string; filterFrom: string | null; filterTo: string | null;
  onOpen: (bookingId: string) => void;
  initialView?: View; initialDate?: string; onCalendarStateChange?: (view: View, date: string) => void;
};
type BookingEvent = { title: string; start: Date; end: Date; booking: VendorBookingSummary };

export function showMoreColumn(row: Element, button: Element): number | null {
  const rowBox = row.getBoundingClientRect(), buttonBox = button.getBoundingClientRect();
  if (!rowBox.width || !buttonBox.width) return null;
  const position = (buttonBox.left + buttonBox.width / 2 - rowBox.left) / rowBox.width;
  if (position < 0 || position >= 1) return null;
  const column = Math.floor(position * 7);
  return getComputedStyle(row).direction === "rtl" ? 6 - column : column;
}

function CalendarToolbar({ label, onNavigate, onView, view }: ToolbarProps<BookingEvent>) {
  return <div className="booking-calendar-toolbar">
    <div className="booking-calendar-navigation">
      <Button type="button" variant="outline" aria-label="Previous date range" onClick={() => onNavigate("PREV")}>Previous</Button>
      <Button type="button" variant="outline" onClick={() => onNavigate("TODAY")}>Today</Button>
      <Button type="button" variant="outline" aria-label="Next date range" onClick={() => onNavigate("NEXT")}>Next</Button>
    </div>
    <strong aria-live="polite">{label}</strong>
    <ToggleGroup className="booking-calendar-view-switcher" variant="workspace" spacing={1} value={[view]} onValueChange={values => { const next = values[0] as View | undefined; if (next) onView(next); }} aria-label="Calendar view">
      <ToggleGroupItem value="month">Month</ToggleGroupItem><ToggleGroupItem value="week">Week</ToggleGroupItem><ToggleGroupItem value="day">Day</ToggleGroupItem><ToggleGroupItem value="agenda">Agenda</ToggleGroupItem>
    </ToggleGroup>
  </div>;
}

export function BookingCalendar({ token, tenantSlug, locationSlug, timeZone, search, status, filterFrom, filterTo, onOpen, initialView, initialDate, onCalendarStateChange }: Props) {
  const [view, setView] = useState<View>(initialView || Views.MONTH);
  const [date, setDate] = useState(() => initialDate ? moment.tz(`${initialDate} 12:00`, "YYYY-MM-DD HH:mm", timeZone).toDate() : new Date());
  const [calendarGeneration, setCalendarGeneration] = useState(0);
  const calendarRef = useRef<HTMLElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLElement | null>(null);
  const popupTriggerRef = useRef<HTMLButtonElement | null>(null);
  const popupOrigin = useRef<{ week: number; column: number } | null>(null);
  const restorePopupFocus = useRef(false);
  const dismissPopup = () => { restorePopupFocus.current = true; setCalendarGeneration(value => value + 1); };
  const syncPopupTheme = useCallback(() => {
    const calendar = calendarRef.current, popup = popupRef.current;
    if (!calendar || !popup?.isConnected) return;
    const styles = getComputedStyle(calendar);
    for (const name of ["--card", "--foreground", "--background", "--secondary", "--primary", "--primary-foreground", "--border", "--ring", "--radius", "--status-success-background", "--status-success-foreground", "--status-warning-background", "--status-warning-foreground", "--status-info-background", "--status-info-foreground"]) {
      popup.style.setProperty(name, styles.getPropertyValue(name));
    }
    popup.dataset.bookingCalendarPopup = "true";
    popup.dataset.bookingTheme = calendar.closest<HTMLElement>(".vendor-workspace")?.dataset.vendorTheme || "light";
  }, []);
  useEffect(() => {
    const workspace = calendarRef.current?.closest<HTMLElement>(".vendor-workspace");
    if (!workspace) return;
    const observer = new MutationObserver(syncPopupTheme);
    observer.observe(workspace, { attributes: true, attributeFilter: ["data-vendor-theme"] });
    return () => { observer.disconnect(); popupRef.current = null; };
  }, [syncPopupTheme]);
  useEffect(() => {
    if (!restorePopupFocus.current) return;
    restorePopupFocus.current = false;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        const origin = popupOrigin.current;
        const row = origin && surfaceRef.current?.querySelectorAll(".rbc-month-row")[origin.week];
        const trigger = row && Array.from(row.querySelectorAll<HTMLButtonElement>(".rbc-show-more"))
          .find(button => showMoreColumn(row, button) === origin?.column);
        (trigger || surfaceRef.current)?.focus();
      });
    });
    return () => { cancelAnimationFrame(firstFrame); cancelAnimationFrame(secondFrame); };
  }, [calendarGeneration]);
  const localizer = useMemo(() => bookingLocalizer(timeZone), [timeZone]);
  // A shared week gutter cannot align 23/25-hour and 24-hour days accurately.
  // Use the template's agenda presentation for that one transition week.
  const transitionWeek = view === Views.WEEK && weekHasOffsetChange(date, timeZone);
  const renderedDate = transitionWeek ? moment(date).tz(timeZone).startOf("week").toDate() : date;
  const showOffsets = view === Views.AGENDA || transitionWeek || (view === Views.DAY && dayHasOffsetChange(date, timeZone));
  const formats = showOffsets ? {
    timeGutterFormat: (value: Date) => formatOffsetTime(value, timeZone),
    eventTimeRangeFormat: ({ start, end }: { start: Date; end: Date }) => `${formatOffsetTime(start, timeZone)} – ${formatOffsetTime(end, timeZone)}`,
    agendaTimeFormat: (value: Date) => formatOffsetTime(value, timeZone),
    agendaTimeRangeFormat: ({ start, end }: { start: Date; end: Date }) => `${formatOffsetTime(start, timeZone)} – ${formatOffsetTime(end, timeZone)}`,
  } : undefined;
  const [from, to] = rangeFor(date, view, timeZone);
  const range = intersectCalendarRange(from, to, filterFrom, filterTo);
  const query = useQuery({
    queryKey: ["vendor-booking-calendar", token, tenantSlug, locationSlug, search, status, range?.[0], range?.[1]],
    enabled: Boolean(range), retry: false, staleTime: Infinity,
    queryFn: ({ signal }) => loadBookingCalendarPages(page => withQueueReadCooldown(() => getBookings(token, tenantSlug, locationSlug, page, search, status, range!, { pageSize: 100, signal, overlapDates: true }))),
  });
  const events = useMemo<BookingEvent[]>(() => (query.data || []).map(booking => ({
    title: `${booking.customerName || "Customer"} · ${booking.serviceName} · ${bookingCalendarStatus(booking).label}`,
    start: new Date(booking.scheduledStartAt), end: new Date(booking.scheduledEndAt), booking,
  })), [query.data]);
  const changeView = (next: View) => { setView(next); onCalendarStateChange?.(next, dateInTimeZone(date, timeZone)); };
  return <section ref={calendarRef} className="booking-calendar" aria-label="Booking calendar">
    <p className="ops-muted">Times shown in {timeZone}. Select a booking to view its details and actions.</p>
    {query.isSuccess ? <p className="ops-muted">Last updated {new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit" }).format(query.dataUpdatedAt)}. Select Refresh bookings to check for changes.</p> : null}
    {transitionWeek ? <p role="status">This week includes a clock change. Showing the week as a list so booking times stay accurate.</p> : null}
    {query.isSuccess && query.isStale ? <p role="status">Bookings may have changed. Select Refresh bookings for the latest.</p> : null}
    {!range ? <p role="status">No dates in this calendar range match the selected date filter.</p> : null}
    {range && query.isPending ? <p role="status">Loading bookings…</p> : null}
    {range && query.isError ? <div role="alert"><p>Could not load all bookings for this calendar. Try again.</p><Button type="button" variant="outline" onClick={() => void query.refetch()}>Retry calendar</Button></div> : null}
    <p className="booking-calendar-scroll-hint ops-muted">Scroll horizontally to see the full calendar.</p>
    <div ref={surfaceRef} className="booking-calendar-surface" role="region" aria-label="Calendar schedule" tabIndex={0} aria-busy={query.isFetching} onKeyDownCapture={event => {
      if (event.key === "Escape" && event.target === popupTriggerRef.current && popupRef.current?.isConnected) {
        event.preventDefault(); event.stopPropagation(); dismissPopup();
      }
    }} onClickCapture={event => {
      const trigger = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".rbc-show-more") : null;
      const row = trigger?.closest(".rbc-month-row");
      const week = row && surfaceRef.current ? Array.from(surfaceRef.current.querySelectorAll(".rbc-month-row")).indexOf(row) : -1;
      const column = row && trigger ? showMoreColumn(row, trigger) : null;
      if (trigger) { popupTriggerRef.current = trigger; popupOrigin.current = week >= 0 && column !== null ? { week, column } : null; }
    }}>
      <ShadcnBigCalendar<BookingEvent> key={calendarGeneration} localizer={localizer} events={range && query.isSuccess ? events : []} date={renderedDate} view={transitionWeek ? Views.AGENDA : view} views={[Views.MONTH, Views.WEEK, Views.DAY, Views.AGENDA]} length={transitionWeek ? 6 : 30} formats={formats}
        onNavigate={(next, _view, action) => { const actual = transitionWeek && (action === "PREV" || action === "NEXT") ? moment(date).tz(timeZone).add(action === "PREV" ? -1 : 1, "week").toDate() : next; setDate(actual); onCalendarStateChange?.(view, dateInTimeZone(actual, timeZone)); }}
        onView={changeView}
        onSelectEvent={event => onOpen(event.booking.id)}
        components={{ toolbar: props => <CalendarToolbar {...props} view={view} onView={changeView} />,
          eventWrapper: ({ event, ...props }) => { const children = (props as { children?: ReactNode }).children; return isValidElement(children) ? cloneElement(children as ReactElement<HTMLAttributes<HTMLElement> & RefAttributes<HTMLElement>>, {
            role: "button", tabIndex: 0, "aria-label": `View ${event.title}`,
            ref: node => {
              const popup = node?.closest<HTMLElement>(".rbc-overlay");
              if (popup) { popupRef.current = popup; syncPopupTheme(); }
              else if (!node) queueMicrotask(() => { if (popupRef.current && !popupRef.current.isConnected) popupRef.current = null; });
            },
            onKeyDown: e => {
              if (e.key === "Escape" && e.currentTarget.closest(".rbc-overlay[data-booking-calendar-popup]")) {
                e.preventDefault(); e.stopPropagation(); dismissPopup();
              } else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(event.booking.id); }
            },
          }) : null; },
          agenda: { event: ({ event }) => <button type="button" className={`booking-calendar-event-button booking-event-${bookingCalendarStatus(event.booking).tone}`} onClick={e => { e.stopPropagation(); onOpen(event.booking.id); }} aria-label={`View ${event.title}`}>{event.title}</button> },
        }} eventPropGetter={event => ({ className: `booking-event-${bookingCalendarStatus(event.booking).tone}` })} popup showMultiDayTimes />
    </div>
    {range && query.isSuccess && !events.length ? <p role="status">No bookings in this date range.</p> : null}
  </section>;
}

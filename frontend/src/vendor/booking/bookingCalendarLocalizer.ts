import moment from "moment-timezone";
import { momentLocalizer, type View, Views } from "react-big-calendar";

/** Scope moment to this calendar; never change the global default zone. */
export function bookingLocalizer(timeZone: string) {
  const inZone = ((...args: unknown[]) => {
    if (!args.length) return moment.tz(timeZone);
    return (moment.tz as unknown as (...values: unknown[]) => moment.Moment)(...args, timeZone);
  }) as unknown as typeof moment;
  Object.assign(inZone, moment);
  const localizer = momentLocalizer(inZone);
  const zoned = (value: Date) => moment(value).tz(timeZone);
  // Use elapsed instants for slots. Wall-clock construction duplicates or
  // reverses slots when a location's clock jumps forward or backward.
  // The library otherwise shifts the gutter to the previous day on DST days.
  // Our elapsed-time slots already account for that change.
  localizer.getTimezoneOffset = () => 0;
  localizer.getDstOffset = () => 0;
  localizer.getTotalMin = (start, end) => moment(end).diff(moment(start), "minutes");
  localizer.getMinutesFromMidnight = value => moment(value).diff(zoned(value).startOf("day"), "minutes");
  localizer.getSlotDate = (value, minute, offset) => {
    return new Date(zoned(value).startOf("day").valueOf() + (minute + offset) * 60_000);
  };
  return localizer;
}

export function weekHasOffsetChange(date: Date, zone: string): boolean {
  const day = moment(date).tz(zone);
  return day.clone().startOf("week").utcOffset() !== day.clone().endOf("week").utcOffset();
}

export function dayHasOffsetChange(date: Date, zone: string): boolean {
  const day = moment(date).tz(zone);
  return day.clone().startOf("day").utcOffset() !== day.clone().endOf("day").utcOffset();
}

export function formatOffsetTime(date: Date, zone: string): string {
  return new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset" }).format(date);
}

export function rangeFor(date: Date, view: View, zone: string): [string, string] {
  const day = moment(date).tz(zone);
  const start = day.clone(); const end = day.clone();
  if (view === Views.MONTH) { start.startOf("month").startOf("week"); end.endOf("month").endOf("week"); }
  else if (view === Views.WEEK) { start.startOf("week"); end.endOf("week"); }
  else if (view === Views.AGENDA) { start.startOf("day"); end.add(30, "days").endOf("day"); }
  else { start.startOf("day"); end.endOf("day"); }
  return [start.format("YYYY-MM-DD"), end.format("YYYY-MM-DD")];
}

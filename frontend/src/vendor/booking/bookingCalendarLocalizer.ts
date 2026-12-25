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
  // React Big Calendar's stock moment localizer calculates DST offsets in the
  // browser timezone. Keep slot placement in the selected location's zone.
  localizer.getTimezoneOffset = value => -zoned(value).utcOffset();
  localizer.getDstOffset = (start, end) => zoned(end).utcOffset() - zoned(start).utcOffset();
  localizer.getTotalMin = (start, end) => moment(end).diff(moment(start), "minutes") + localizer.getDstOffset(start, end);
  localizer.getMinutesFromMidnight = value => zoned(value).hour() * 60 + zoned(value).minute();
  localizer.getSlotDate = (value, minute, offset) => {
    const total = minute + offset;
    const day = zoned(value).startOf("day").add(Math.floor(total / 1440), "days");
    const wallMinutes = ((total % 1440) + 1440) % 1440;
    return moment.tz(`${day.format("YYYY-MM-DD")} ${String(Math.floor(wallMinutes / 60)).padStart(2, "0")}:${String(wallMinutes % 60).padStart(2, "0")}`, "YYYY-MM-DD HH:mm", timeZone).toDate();
  };
  return localizer;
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

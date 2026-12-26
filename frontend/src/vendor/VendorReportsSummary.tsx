import React, { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  getVendorReportsSummary, locationLocalDate, reportRange, shiftReportDate,
  type VendorReportCounts,
} from "../api/vendorReports";
import { Field, FieldLabel } from "./components/ui/field";
import { Input } from "./components/ui/input";
import { Button } from "./components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "./components/ui/alert";
import { OperationMetric, OperationPanel } from "./OperationsUi";

type Props = {
  token: string;
  tenantSlug: string;
  locationSlug: string;
  locationName: string;
  timezone: string;
};

const dailyLabels: Array<[keyof VendorReportCounts, string]> = [
  ["queueTicketsServed", "Queue tickets served"],
  ["queueServicesCompleted", "Queue services completed"],
  ["bookingRequestsCreated", "Booking requests created"],
  ["bookingsActiveConfirmedForScheduledDate", "Currently confirmed bookings"],
  ["bookingsCompletedForScheduledDate", "Completed bookings"],
];

function localDayLabel(date: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" })
    .format(new Date(`${date}T00:00:00.000Z`));
}

type ReportRange = { from: string; to: string };

export function recentReportDays(days: number, timezone: string, now = new Date()) {
  const through = locationLocalDate(now, timezone);
  return { from: shiftReportDate(through, 1 - days), through };
}

export function requestVendorReportRange(
  next: ReportRange,
  applied: ReportRange,
  isFetching: boolean,
  refreshInFlight: { current: string | null },
  setApplied: (range: ReportRange) => void,
  refetch: () => Promise<unknown>,
) {
  if (next.from !== applied.from || next.to !== applied.to) {
    setApplied(next);
    return;
  }
  const key = `${next.from}:${next.to}`;
  if (isFetching || refreshInFlight.current === key) return;
  refreshInFlight.current = key;
  try {
    void refetch().catch(() => undefined).finally(() => {
      if (refreshInFlight.current === key) refreshInFlight.current = null;
    });
  } catch (error) {
    refreshInFlight.current = null;
    throw error;
  }
}

export function VendorReportsError({ onRetry }: { onRetry: () => void }) {
  return <Alert variant="destructive"><AlertTitle>Could not load this report</AlertTitle><AlertDescription><p>Try the selected dates again.</p><Button type="button" variant="outline" onClick={onRetry}>Retry report</Button></AlertDescription></Alert>;
}

export function VendorReportsSummary({ token, tenantSlug, locationSlug, locationName, timezone }: Props) {
  const [today] = useState(() => locationLocalDate(new Date(), timezone));
  const [from, setFrom] = useState(() => shiftReportDate(today, -6));
  const [through, setThrough] = useState(today);
  const [applied, setApplied] = useState(() => reportRange(shiftReportDate(today, -6), today));
  const [validationError, setValidationError] = useState("");
  const refreshInFlight = useRef<string | null>(null);
  const query = useQuery({
    queryKey: ["vendor-reports-summary", tenantSlug, locationSlug, applied.from, applied.to],
    queryFn: () => getVendorReportsSummary(token, tenantSlug, locationSlug, applied),
    enabled: Boolean(token && tenantSlug && locationSlug),
  });
  const summary = query.data;
  const empty = Boolean(summary && Object.values(summary.totals).every((count) => count === 0));

  function showRange(next: ReportRange) {
    requestVendorReportRange(next, applied, query.isFetching, refreshInFlight, setApplied, query.refetch);
    setValidationError("");
  }

  function applyRange(event: React.FormEvent) {
    event.preventDefault();
    try {
      showRange(reportRange(from, through));
    } catch (cause) {
      setValidationError(cause instanceof Error ? cause.message : "Choose valid report dates.");
    }
  }

  function selectRecent(days: number) {
    const range = recentReportDays(days, timezone);
    setFrom(range.from);
    setThrough(range.through);
    showRange(reportRange(range.from, range.through));
  }

  return <section className="reports-history" aria-labelledby="reports-history-title">
    <div className="ops-list-heading">
      <div>
        <h2 className="account-panel-title" id="reports-history-title">Activity over time</h2>
        <p className="ops-muted">Queue and booking counts for {locationName}. Dates use {timezone}.</p>
      </div>
    </div>
    <OperationPanel>
      <form className="reports-range-form" onSubmit={applyRange}>
        <Field><FieldLabel htmlFor="report-from">From</FieldLabel><Input id="report-from" type="date" value={from} onChange={(event) => setFrom(event.currentTarget.value)} aria-invalid={Boolean(validationError)} required /></Field>
        <Field><FieldLabel htmlFor="report-through">Through (inclusive)</FieldLabel><Input id="report-through" type="date" value={through} onChange={(event) => setThrough(event.currentTarget.value)} aria-invalid={Boolean(validationError)} required /></Field>
        <Button type="submit">Show report</Button>
      </form>
      <div className="reports-range-presets" aria-label="Recent report ranges">
        <Button type="button" variant="outline" onClick={() => selectRecent(7)}>Last 7 days</Button>
        <Button type="button" variant="outline" onClick={() => selectRecent(30)}>Last 30 days</Button>
      </div>
      <p className="ops-muted">Choose 1 to 90 location-local days. Booking confirmation and completion counts show current status for bookings scheduled in the range.</p>
      {validationError ? <p role="alert" className="reports-validation-error">{validationError}</p> : null}
    </OperationPanel>

    {query.isPending ? <p role="status" className="ops-muted">Loading historical activity…</p> : null}
    {query.isError ? <VendorReportsError onRetry={() => void query.refetch()} /> : null}
    {summary && !query.isError ? <>
      <p className="ops-muted" role="status">Showing {localDayLabel(summary.from)} through {localDayLabel(shiftReportDate(summary.to, -1))} at {summary.scope.timezone}. Updated {new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: summary.scope.timezone }).format(new Date(summary.asOf))}.</p>
      <div className="ops-grid report-metrics">
        <OperationMetric label="Queue tickets served" value={summary.totals.queueTicketsServed} detail="Served tickets by queue date" />
        <OperationMetric label="Queue services completed" value={summary.totals.queueServicesCompleted} detail="Completed service outcomes by queue date" />
        <OperationMetric label="Booking requests created" value={summary.totals.bookingRequestsCreated} detail="Requests created in this date range" />
        <OperationMetric label="Currently confirmed bookings" value={summary.totals.bookingsActiveConfirmedForScheduledDate} detail="Current status; grouped by scheduled date" />
        <OperationMetric label="Completed bookings" value={summary.totals.bookingsCompletedForScheduledDate} detail="Current status; grouped by scheduled date" />
      </div>
      {empty ? <Alert><AlertTitle>No activity in this range</AlertTitle><AlertDescription>The selected location has no matching queue or booking activity. Try a wider date range or another location.</AlertDescription></Alert> : null}
      <OperationPanel>
        <h3 className="account-panel-title">Daily counts</h3>
        <p className="ops-muted">Each day uses the selected location’s time zone. Zero-activity days are included.</p>
        <ul className="reports-daily-list" aria-label="Daily queue and booking counts" tabIndex={0}>
          {summary.daily.map((day) => <li key={day.date} className="reports-daily-item"><h4>{localDayLabel(day.date)}</h4><dl>{dailyLabels.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{day[key]}</dd></div>)}</dl></li>)}
        </ul>
      </OperationPanel>
    </> : null}
  </section>;
}

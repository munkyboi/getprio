import { useEffect, useId, useRef, useState } from "react";
import { IconDownload } from "@tabler/icons-react";
import type { HistoryExportRange } from "@shared";

import { exportHistory, HISTORY_EXPORT_COLUMNS, HISTORY_EXPORT_COLUMN_LABELS, type HistoryExportColumn } from "../api/vendorDashboardExport";
import { getErrorMessage } from "../utils/errors";
import { OperationButton, OperationSelect } from "./OperationsUi";
import { TaskDialog } from "./TaskDialog";
import { Checkbox } from "./components/ui/checkbox";
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "./components/ui/field";

type Format = "csv" | "pdf";

const rangeLabels: Record<HistoryExportRange, string> = {
  today: "Today",
  week: "1 Week",
  month: "1 Month",
  quarter: "3 Months",
  year: "1 Year"
};

type Props = {
  token: string;
  tenantSlug: string;
  locationSlug: string;
  formats: Format[];
  ranges: HistoryExportRange[];
  disabled: boolean;
};

export function HistoryExportDialog({ token, tenantSlug, locationSlug, formats, ranges, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const [chosenFormat, setChosenFormat] = useState<Format | null>(null);
  const [chosenRange, setChosenRange] = useState<HistoryExportRange | null>(null);
  const [columns, setColumns] = useState<HistoryExportColumn[]>(HISTORY_EXPORT_COLUMNS);
  const columnsId = useId();
  const hasColumns = columns.length > 0;
  const allColumns = columns.length === HISTORY_EXPORT_COLUMNS.length;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const format = chosenFormat && formats.includes(chosenFormat) ? chosenFormat : formats[0];
  const range = chosenRange && ranges.includes(chosenRange) ? chosenRange : ranges[0];

  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current || disabled || !format || !range || !hasColumns) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setBusy(true);
    try {
      const response = await exportHistory(token, tenantSlug, locationSlug, range, format, controller.signal, columns);
      if (!response.ok) throw new Error("Unable to export history. Try again.");
      const blob = await response.blob();
      if (controller.signal.aborted) return;

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${tenantSlug}-${range}-history.${format}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setOpen(false);
    } catch (cause) {
      if (!controller.signal.aborted) setError(getErrorMessage(cause));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function close() {
    if (request.current) return;
    setError("");
    setOpen(false);
  }

  return (
    <>
      <OperationButton
        type="button"
        variant="outline"
        disabled={disabled}
        onClick={event => {
          event.currentTarget.focus();
          setError("");
          setColumns(HISTORY_EXPORT_COLUMNS);
          setOpen(true);
        }}
      >
        <IconDownload aria-hidden="true" data-icon="inline-start" />
        Export history
      </OperationButton>
      <TaskDialog
        opened={open}
        onClose={close}
        busy={busy}
        headingEyebrow="QUEUE REPORTS"
        title="Export history"
        description="Download completed queue activity for the selected period at this location."
        className="history-export-dialog"
        footer={
          <>
            <OperationButton variant="outline" disabled={busy} onClick={close}>Cancel</OperationButton>
            <OperationButton disabled={busy || disabled || !format || !range || !hasColumns} loading={busy} onClick={() => void download()}>
              Download
            </OperationButton>
          </>
        }
      >
        <div className="ops-stack">
          <OperationSelect
            label="Export type"
            data={formats.map(value => ({ value, label: value.toUpperCase() }))}
            value={format ?? null}
            disabled={busy}
            onChange={value => setChosenFormat(formats.find(item => item === value) ?? null)}
          />
          <OperationSelect
            label="Export period"
            data={ranges.map(value => ({ value, label: rangeLabels[value] }))}
            value={range ?? null}
            disabled={busy}
            onChange={value => setChosenRange(ranges.find(item => item === value) ?? null)}
          />
          <FieldSet className="history-export-columns" disabled={busy}>
            <FieldLegend variant="label">Columns to export</FieldLegend>
            <Field orientation="horizontal">
              <Checkbox
                id={columnsId}
                className="history-export-select-all"
                checked={allColumns}
                indeterminate={hasColumns && !allColumns}
                disabled={busy}
                onCheckedChange={() => setColumns(allColumns ? [] : HISTORY_EXPORT_COLUMNS)}
              />
              <FieldLabel htmlFor={columnsId}>Select all</FieldLabel>
            </Field>
            <FieldGroup className="history-export-column-options">
              {HISTORY_EXPORT_COLUMNS.map(column => {
                const id = `${columnsId}-${column}`;
                return (
                  <Field key={column} orientation="horizontal">
                    <Checkbox
                      id={id}
                      checked={columns.includes(column)}
                      disabled={busy}
                      onCheckedChange={checked => setColumns(current => checked
                        ? HISTORY_EXPORT_COLUMNS.filter(key => key === column || current.includes(key))
                        : current.filter(key => key !== column))}
                    />
                    <FieldLabel htmlFor={id}>{HISTORY_EXPORT_COLUMN_LABELS[column]}</FieldLabel>
                  </Field>
                );
              })}
            </FieldGroup>
            {!hasColumns ? <p role="status" className="ops-muted">Select at least one column to download.</p> : null}
          </FieldSet>
          {error ? <p role="alert">{error}</p> : null}
        </div>
      </TaskDialog>
    </>
  );
}

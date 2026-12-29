import { useId, useState, type ReactNode } from "react";
import { IconArrowsSort, IconColumns3, IconFilter, IconSearch } from "@tabler/icons-react";

import type { TicketStatus } from "@shared";
import { ScrollArea } from "./components/ui/scroll-area";
import { DateRangePicker } from "./components/ui/date-range-picker";
import { recordStatusLabel, type HistoryPeriod, type RecordsDateRange } from "./vendorRecordsFilters";
import { OperationEmpty, OperationPagination } from "./OperationsUi";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "./components/ui/popover";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./components/ui/table";

export interface RecordsColumn<Row, Sort extends string> {
  label: string;
  cell: (row: Row) => ReactNode;
  required?: boolean;
  sort?: { ascending: Sort; descending: Sort };
}

type RecordsTimeFilter =
  | { kind: "dates"; value: RecordsDateRange; onChange: (value: RecordsDateRange) => void }
  | { kind: "period"; value: HistoryPeriod; options: readonly { value: HistoryPeriod; label: string }[]; onChange: (value: HistoryPeriod) => void };

type Props<Row, Sort extends string> = {
  name: string;
  noun: string;
  search: string;
  placeholder: string;
  onSearch: (value: string) => void;
  statuses: readonly TicketStatus[];
  statusOptions: readonly TicketStatus[];
  onStatuses: (values: TicketStatus[]) => void;
  timeFilter: RecordsTimeFilter;
  onClearFilters: () => void;
  sort: Sort;
  sortOptions: readonly { value: Sort; label: string }[];
  onSort: (value: Sort) => void;
  columns: readonly RecordsColumn<Row, Sort>[];
  rows: readonly Row[];
  count: number;
  page: number;
  pageSize: number;
  totalPages: number;
  onPage: (page: number) => void;
  emptyTitle: string;
  emptyText: string;
};

export function VendorRecordsTable<Row extends { id: string }, Sort extends string>({
  name, noun, search, placeholder, onSearch, statuses, statusOptions, onStatuses, timeFilter, onClearFilters,
  sort, sortOptions, onSort, columns,
  rows, count, page, pageSize, totalPages, onPage, emptyTitle, emptyText
}: Props<Row, Sort>) {
  const searchId = useId();
  const sortGroup = useId();
  const filterId = useId();
  const [showFilters, setShowFilters] = useState(false);
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const [sortOpen, setSortOpen] = useState(false);
  const [columnSearch, setColumnSearch] = useState("");
  const visibleColumns = columns.filter(column => !hiddenColumns.includes(column.label));
  const first = rows.length ? (page - 1) * pageSize + 1 : 0;

  const periodLabel = timeFilter.kind === "period" && timeFilter.value !== "all"
    ? timeFilter.options.find(option => option.value === timeFilter.value)?.label
    : null;
  const dates = timeFilter.kind === "dates" ? timeFilter.value : null;
  const filtering = Boolean(periodLabel || dates?.[0] || dates?.[1] || statuses.length);

  function toggleStatus(status: TicketStatus) {
    onStatuses(statuses.includes(status) ? statuses.filter(item => item !== status) : [...statuses, status]);
  }

  return (
    <div className="request-table-surface booking-advanced-surface vendor-records-surface">
      <div className="booking-advanced-toolbar vendor-records-toolbar">
        <div className="booking-advanced-top"><div className="booking-advanced-search">
          <label className="vendor-visually-hidden" htmlFor={searchId}>Search loaded {name.toLowerCase()}</label>
          <IconSearch className="booking-search-icon" aria-hidden="true" />
          <Input
            id={searchId}
            type="search"
            value={search}
            placeholder={placeholder}
            onChange={event => onSearch(event.currentTarget.value)}
          />
        </div></div>
        <div className="booking-advanced-actions">
          <Button type="button" variant="ghost" className="booking-filters-trigger" aria-controls={filterId}
            aria-expanded={showFilters} onClick={() => setShowFilters(value => !value)}>
            <IconFilter aria-hidden="true" data-icon="inline-start" />Filters
          </Button>
          <Popover open={sortOpen} onOpenChange={setSortOpen}>
            <PopoverTrigger render={<Button type="button" variant="ghost" className="booking-filters-trigger" />}>
              <IconArrowsSort aria-hidden="true" data-icon="inline-start" />
              Sort
            </PopoverTrigger>
            <PopoverContent align="start" className="vendor-records-options">
              <PopoverTitle>Sort by</PopoverTitle>
              <fieldset aria-label="Sort by">
                {sortOptions.map(option => (
                  <label key={option.value}>
                    <input
                      type="radio"
                      name={sortGroup}
                      checked={sort === option.value}
                      onChange={() => {
                        onSort(option.value);
                        setSortOpen(false);
                      }}
                    />
                    {option.label}
                  </label>
                ))}
              </fieldset>
            </PopoverContent>
          </Popover>
          <span role="status">{count} matching {noun}{count === 1 ? "" : "s"}</span>
          <Popover>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="icon" aria-label="Columns" />}>
              <IconColumns3 aria-hidden="true" />
            </PopoverTrigger>
            <PopoverContent align="end" className="booking-columns-popover vendor-records-options vendor-records-columns">
              <PopoverTitle className="booking-columns-title">Visible columns</PopoverTitle>
              <Input aria-label="Search columns" placeholder="Search columns" value={columnSearch}
                onChange={event => setColumnSearch(event.currentTarget.value)} />
              <fieldset aria-label="Visible columns">
                {columns.filter(column => column.label.toLowerCase().includes(columnSearch.trim().toLowerCase())).map(column => (
                  <label key={column.label}>
                    <input
                      type="checkbox"
                      checked={!hiddenColumns.includes(column.label)}
                      disabled={column.required}
                      onChange={event => {
                        const visible = event.currentTarget.checked;
                        setHiddenColumns(current => visible
                          ? current.filter(label => label !== column.label)
                          : [...current, column.label]);
                      }}
                    />
                    {column.label}
                  </label>
                ))}
              </fieldset>
              <Button type="button" variant="outline" onClick={() => { setHiddenColumns([]); setColumnSearch(""); }}>Reset columns</Button>
            </PopoverContent>
          </Popover>
        </div>
        {filtering ? (
          <div className="booking-filter-tokens" aria-label="Active filters">
            {statuses.map(status => <Button type="button" variant="outline" key={status} onClick={() => toggleStatus(status)}>
              Status: {recordStatusLabel(status)} ×
            </Button>)}
            {timeFilter.kind === "dates" && dates?.[0] ? <Button type="button" variant="outline" onClick={() => timeFilter.onChange([null, dates[1]])}>
              From: {dates[0].toLocaleDateString()} ×
            </Button> : null}
            {timeFilter.kind === "dates" && dates?.[1] ? <Button type="button" variant="outline" onClick={() => timeFilter.onChange([dates[0], null])}>
              To: {dates[1].toLocaleDateString()} ×
            </Button> : null}
            {timeFilter.kind === "period" && periodLabel ? <Button type="button" variant="outline" onClick={() => timeFilter.onChange("all")}>
              Period: {periodLabel} ×
            </Button> : null}
          </div>
        ) : null}
        <div id={filterId} className="booking-advanced-filters vendor-records-filters" hidden={!showFilters}>
          {timeFilter.kind === "dates" ? (
            <details open>
              <summary>Date range</summary>
              <DateRangePicker value={timeFilter.value} onChange={timeFilter.onChange} dateLabel="Latest visit date" />
            </details>
          ) : (
            <details open>
              <summary>History period</summary>
              {timeFilter.options.map(option => (
                <label key={option.value}>
                  <input type="radio" name={`${filterId}-period`} checked={timeFilter.value === option.value}
                    onChange={() => timeFilter.onChange(option.value)} />
                  {option.label}
                </label>
              ))}
              <p className="ops-muted">Uses the location’s calendar and includes today.</p>
            </details>
          )}
          <details>
            <summary>Status</summary>
            {statusOptions.map(status => (
              <label key={status}>
                <input type="checkbox" checked={statuses.includes(status)} onChange={() => toggleStatus(status)} />
                {recordStatusLabel(status)}
              </label>
            ))}
          </details>
          <Button type="button" variant="outline" onClick={onClearFilters}>Clear filters</Button>
        </div>
      </div>
      {rows.length ? <div className="ops-table vendor-records-table">
        <ScrollArea className="booking-scroll-area" horizontal viewportProps={{
          role: "region",
          "aria-label": `${name} records table`,
          tabIndex: 0,
          onScroll: event => {
            event.currentTarget.dataset.scrolled = event.currentTarget.scrollLeft > 1 ? "true" : "false";
          }
        }}>
        <Table role="table" className="ops-data-table" aria-label={name}>
          <TableHeader role="rowgroup">
            <TableRow role="row">
              {visibleColumns.map(column => {
                const orders = column.sort;
                const direction = orders && (sort === orders.ascending ? "ascending" : sort === orders.descending ? "descending" : undefined);
                return (
                  <TableHead key={column.label} role="columnheader" scope="col" aria-sort={direction}>
                    {orders ? <Button type="button" variant="ghost" className="booking-sort-button"
                      onClick={() => onSort(direction === "ascending" ? orders.descending : orders.ascending)}>
                      {column.label} {direction ? (direction === "ascending" ? "↑" : "↓")
                        : <IconArrowsSort aria-hidden="true" className="booking-sort-inactive" />}
                    </Button> : column.label}
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>
          <TableBody role="rowgroup">
            {rows.map(row => (
              <tr role="row" className="vendor-records-row" key={row.id}>
                {visibleColumns.map(column => (
                  <TableCell key={column.label} role="cell" data-label={column.label}>
                    {column.cell(row)}
                  </TableCell>
                ))}
              </tr>
            ))}
          </TableBody>
        </Table>
        </ScrollArea>
      </div> : <OperationEmpty title={emptyTitle} text={emptyText} />}
      {count > 0 ? (
        <div className="ops-row ops-between">
          <p className="ops-muted">Showing {first}-{first + rows.length - 1} of {count}</p>
          {totalPages > 1 ? <OperationPagination total={totalPages} value={page} onChange={onPage} /> : null}
        </div>
      ) : null}
    </div>
  );
}

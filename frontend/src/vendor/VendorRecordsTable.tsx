import { useId, useState, type ReactNode } from "react";
import { IconArrowsSort, IconColumns3, IconSearch } from "@tabler/icons-react";

import { OperationEmpty, OperationPagination } from "./OperationsUi";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "./components/ui/popover";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./components/ui/table";

export interface RecordsColumn<Row> {
  label: string;
  cell: (row: Row) => ReactNode;
  required?: boolean;
}

type Props<Row, Sort extends string> = {
  name: string;
  noun: string;
  search: string;
  placeholder: string;
  onSearch: (value: string) => void;
  sort: Sort;
  sortOptions: readonly { value: Sort; label: string }[];
  onSort: (value: Sort) => void;
  columns: readonly RecordsColumn<Row>[];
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
  name, noun, search, placeholder, onSearch, sort, sortOptions, onSort, columns,
  rows, count, page, pageSize, totalPages, onPage, emptyTitle, emptyText
}: Props<Row, Sort>) {
  const searchId = useId();
  const sortGroup = useId();
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]);
  const [sortOpen, setSortOpen] = useState(false);
  const visibleColumns = columns.filter(column => !hiddenColumns.includes(column.label));
  const first = rows.length ? (page - 1) * pageSize + 1 : 0;

  return (
    <>
      <div className="booking-advanced-toolbar vendor-records-toolbar">
        <div className="booking-advanced-search">
          <label className="vendor-visually-hidden" htmlFor={searchId}>Search loaded {name.toLowerCase()}</label>
          <IconSearch className="booking-search-icon" aria-hidden="true" />
          <Input
            id={searchId}
            type="search"
            value={search}
            placeholder={placeholder}
            onChange={event => onSearch(event.currentTarget.value)}
          />
        </div>
        <div className="booking-advanced-actions">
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
            <PopoverContent align="end" className="vendor-records-options">
              <PopoverTitle>Visible columns</PopoverTitle>
              <fieldset aria-label="Visible columns">
                {columns.map(column => (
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
              <Button type="button" variant="outline" onClick={() => setHiddenColumns([])}>Reset columns</Button>
            </PopoverContent>
          </Popover>
        </div>
      </div>
      <div className="ops-table vendor-records-table">
        <Table role="table" className="ops-data-table" aria-label={name}>
          <TableHeader role="rowgroup">
            <TableRow role="row">
              {visibleColumns.map(column => (
                <TableHead key={column.label} role="columnheader" scope="col">{column.label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody role="rowgroup">
            {rows.length ? rows.map(row => (
              <TableRow role="row" key={row.id}>
                {visibleColumns.map(column => (
                  <TableCell key={column.label} role="cell" data-label={column.label}>
                    {column.cell(row)}
                  </TableCell>
                ))}
              </TableRow>
            )) : (
              <TableRow role="row">
                <TableCell role="cell" colSpan={visibleColumns.length}>
                  <OperationEmpty title={emptyTitle} text={emptyText} />
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {count > 0 ? (
        <div className="ops-row ops-between">
          <p className="ops-muted">Showing {first}–{first + rows.length - 1} of {count}</p>
          {totalPages > 1 ? <OperationPagination total={totalPages} value={page} onChange={onPage} /> : null}
        </div>
      ) : null}
    </>
  );
}

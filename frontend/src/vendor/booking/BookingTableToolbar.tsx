import { useEffect, useState, type ReactNode } from 'react';
import { IconFilter, IconColumns3, IconSearch } from '@tabler/icons-react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../components/ui/popover';
import { DateRangePicker } from '../components/ui/date-range-picker';
import { defaultBookingTableFilters, parseBookingQuery, type BookingTableFilters } from './bookingTableFilters';
import './bookingTableToolbar.css';

export type BookingColumn = 'id' | 'reference' | 'customer' | 'schedule' | 'status' | 'checkedIn' | 'receipt';
export const defaultColumns: BookingColumn[] = ['reference', 'customer', 'schedule', 'status'];
export const columnLabels: Record<BookingColumn, string> = { id: 'ID', reference: 'Reference', customer: 'Customer', schedule: 'Schedule', status: 'Status and payment', checkedIn: 'Checked in', receipt: 'Receipt on file' };
const statuses = ['pending','confirmed','rescheduled','completed','canceled','disputed','reviewed','unfulfilled','missed','expired'];
const payments = ['unpaid','pending','paid','failed','refunded'];
const searchFields = [
  { key: 'status', label: 'Booking status', values: statuses },
  { key: 'payment', label: 'Payment status', values: payments },
  { key: 'checked-in', label: 'Checked in', values: ['yes', 'no'] },
  { key: 'receipt', label: 'Receipt on file', values: ['yes', 'no'] },
] as const;
type SearchSuggestion = { kind: 'field' | 'value' | 'search'; label: string; value: string };
export function BookingTableToolbar({ search, setSearch, filters, setFilters, dates, setDates, columns, setColumns, count, createAction }: { search: string; setSearch: (value: string) => void; filters: BookingTableFilters; setFilters: (value: BookingTableFilters) => void; dates: [Date | null, Date | null]; setDates: (value: [Date | null, Date | null]) => void; columns: BookingColumn[]; setColumns: (value: BookingColumn[]) => void; count: number | null; createAction?: ReactNode }) {
  const [showFilters, setShowFilters] = useState(false);
  const [showColumns, setShowColumns] = useState(false);
  const [columnSearch, setColumnSearch] = useState("");
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const [draft, setDraft] = useState(search);
  useEffect(() => setDraft(search), [search]);
  const [suggestions, setSuggestions] = useState(false);
  const updateList = (key: 'statuses' | 'paymentStatuses', item: string) => setFilters({ ...filters, [key]: filters[key].includes(item) ? filters[key].filter(v => v !== item) : [...filters[key], item] });
  const last = /\s$/.test(draft) ? '' : draft.trim().split(/\s+/).at(-1) || '';
  const [fieldName, valuePrefix] = last.toLowerCase().split(':');
  const field = last.includes(':') ? searchFields.find(item => item.key === fieldName) : undefined;
  const matches: SearchSuggestion[] = field
    ? field.values.filter(value => value.startsWith(valuePrefix || '')).map(value => ({ kind: 'value', label: `${field.label}: ${value}`, value: `${field.key}:${value}` }))
    : last.includes(':') ? [] : searchFields.filter(item => !last || item.key.startsWith(last.toLowerCase()) || item.label.toLowerCase().includes(last.toLowerCase())).map(item => ({ kind: 'field', label: item.label, value: item.key }));
  if (draft.trim()) matches.push({ kind: 'search', label: `Search for “${draft.trim()}”`, value: draft });
  useEffect(() => { if (suggestions && activeSuggestion >= 0) document.getElementById(`booking-suggestion-${activeSuggestion}`)?.scrollIntoView({ block: 'nearest' }); }, [suggestions, activeSuggestion]);
  function chooseSuggestion(item: SearchSuggestion) {
    if (item.kind === 'field') {
      const prefix = last ? draft.slice(0, draft.lastIndexOf(last)) : draft;
      setDraft(`${prefix}${item.value}:`); setActiveSuggestion(-1); setSuggestions(true); return;
    }
    const text = item.kind === 'search' ? draft : `${last ? draft.slice(0, draft.lastIndexOf(last)) : draft}${item.value}`;
    const parsed = parseBookingQuery(text, filters);
    setFilters(parsed.filters); setDraft(parsed.search); setSearch(parsed.search); setSuggestions(false); setActiveSuggestion(-1);
  }
  return <div className="booking-advanced-toolbar">
    <div className="booking-advanced-top"><div className="booking-advanced-search" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { setSuggestions(false); setActiveSuggestion(-1); } }}>
      <label className="vendor-visually-hidden" htmlFor="booking-advanced-search">Search bookings</label>
      <IconSearch className="booking-search-icon" aria-hidden="true" />
      <Input id="booking-advanced-search" value={draft} placeholder="Search bookings or add a filter…" role="combobox" aria-expanded={suggestions} aria-controls="booking-filter-suggestions" aria-autocomplete="list" aria-activedescendant={suggestions && activeSuggestion >= 0 && matches[activeSuggestion] ? `booking-suggestion-${activeSuggestion}` : undefined}
        onFocus={() => { setSuggestions(true); setActiveSuggestion(-1); }} onClick={() => { if (!suggestions) { setSuggestions(true); setActiveSuggestion(-1); } }} onChange={event => { setDraft(event.target.value); setSuggestions(true); setActiveSuggestion(-1); }}
        onKeyDown={event => {
          if (event.key === 'Escape' && suggestions) { event.preventDefault(); event.stopPropagation(); setSuggestions(false); setActiveSuggestion(-1); }
          else if (event.key === 'ArrowDown' && matches.length) { event.preventDefault(); setSuggestions(true); setActiveSuggestion(index => (index + 1) % matches.length); }
          else if (event.key === 'ArrowUp' && matches.length) { event.preventDefault(); setSuggestions(true); setActiveSuggestion(index => index < 0 ? matches.length - 1 : (index + matches.length - 1) % matches.length); }
          else if (event.key === 'Enter') { event.preventDefault(); if (suggestions && activeSuggestion >= 0 && matches[activeSuggestion]) chooseSuggestion(matches[activeSuggestion]); else chooseSuggestion({ kind: 'search', label: '', value: draft }); }
        }} />
      {suggestions ? <div className="booking-search-overlay"><div id="booking-filter-suggestions" role="listbox" className="booking-filter-suggestions">{matches.map((item,index) => <button id={`booking-suggestion-${index}`} type="button" role="option" tabIndex={-1} aria-selected={index === activeSuggestion} key={`${item.kind}-${item.value}`} onMouseDown={event => event.preventDefault()} onClick={() => chooseSuggestion(item)}>{item.label}</button>)}</div><p className="booking-search-hint">↑ ↓ Navigate · Enter Select · Esc Close</p></div> : null}
    </div>{createAction}</div>
    <div className="booking-advanced-actions"><Button variant="ghost" className="booking-filters-trigger" type="button" aria-expanded={showFilters} aria-controls="booking-advanced-filters" onClick={() => setShowFilters(v => !v)}><IconFilter aria-hidden="true" data-icon="inline-start" />Filters</Button><span>{count === null ? 'Loading bookings…' : `${count} matching bookings`}</span><Popover open={showColumns} onOpenChange={setShowColumns}><PopoverTrigger render={<Button variant="ghost" size="icon" type="button" aria-label="Columns" />}><IconColumns3 aria-hidden="true" /></PopoverTrigger><PopoverContent align="end" className="booking-columns-popover"><PopoverTitle className="booking-columns-title">Visible columns</PopoverTitle><div id="booking-visible-columns"><Input aria-label="Search columns" value={columnSearch} onChange={e => setColumnSearch(e.target.value)} placeholder="Search columns" />{(Object.keys(columnLabels) as BookingColumn[]).filter(key => columnLabels[key].toLowerCase().includes(columnSearch.toLowerCase())).map(key => <label key={key}><input type="checkbox" checked={columns.includes(key)} disabled={key === "reference"} onChange={e => setColumns(e.target.checked ? [...columns,key] : columns.filter(v => v !== key))} /> {columnLabels[key]}</label>)}<Button variant="outline" type="button" onClick={() => setColumns(defaultColumns)}>Reset columns</Button></div></PopoverContent></Popover></div>
    {filters.statuses.length || filters.paymentStatuses.length || filters.checkedIn !== undefined || filters.hasReceipt !== undefined || dates[0] || dates[1] ? <div className="booking-filter-tokens" aria-label="Active filters">{filters.statuses.map(v => <Button type="button" variant="outline" key={`s-${v}`} onClick={() => updateList('statuses',v)}>Status: {v} ×</Button>)}{filters.paymentStatuses.map(v => <Button type="button" variant="outline" key={`p-${v}`} onClick={() => updateList('paymentStatuses',v)}>Payment: {v} ×</Button>)}{(['checkedIn','hasReceipt'] as const).map(key => filters[key] !== undefined ? <Button type="button" variant="outline" key={key} onClick={() => setFilters({ ...filters, [key]: undefined })}>{key === 'checkedIn' ? 'Checked in' : 'Receipt'}: {filters[key] ? 'Yes' : 'No'} ×</Button> : null)}{dates[0] ? <Button type="button" variant="outline" onClick={() => setDates([null, dates[1]])}>From: {dates[0].toLocaleDateString()} ×</Button> : null}{dates[1] ? <Button type="button" variant="outline" onClick={() => setDates([dates[0], null])}>To: {dates[1].toLocaleDateString()} ×</Button> : null}</div> : null}

    <div id="booking-advanced-filters" className="booking-advanced-filters" hidden={!showFilters}>
      <details open><summary>Date range</summary><DateRangePicker value={dates} onChange={setDates} /></details>
      <details><summary>Status</summary>{statuses.map(v => <label key={v}><input type="checkbox" checked={filters.statuses.includes(v)} onChange={() => updateList('statuses',v)} /> {v}</label>)}</details>
      <details><summary>Payment</summary>{payments.map(v => <label key={v}><input type="checkbox" checked={filters.paymentStatuses.includes(v)} onChange={() => updateList('paymentStatuses',v)} /> {v}</label>)}</details>
      <details><summary>Checked in</summary>{(['all','yes','no'] as const).map(v => <label key={v}><input type="radio" name="booking-checked-filter" checked={v === 'all' ? filters.checkedIn === undefined : filters.checkedIn === (v === 'yes')} onChange={() => setFilters({ ...filters, checkedIn: v === 'all' ? undefined : v === 'yes' })} /> {v}</label>)}</details>
      <details><summary>Receipt on file</summary>{(['all','yes','no'] as const).map(v => <label key={v}><input type="radio" name="booking-receipt-filter" checked={v === 'all' ? filters.hasReceipt === undefined : filters.hasReceipt === (v === 'yes')} onChange={() => setFilters({ ...filters, hasReceipt: v === 'all' ? undefined : v === 'yes' })} /> {v}</label>)}</details>
      <Button type="button" variant="outline" onClick={() => { setFilters(defaultBookingTableFilters); setDates([null,null]); setDraft(''); setSearch(''); }}>Clear filters</Button>
    </div>
  </div>;
}

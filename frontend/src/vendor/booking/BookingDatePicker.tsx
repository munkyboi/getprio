import { useId, useRef } from 'react';
import { IconCalendar } from '@tabler/icons-react';
import { Field, FieldLabel } from '../components/ui/field';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '../components/ui/input-group';
import { Calendar } from '../components/ui/calendar';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../components/ui/popover';
import { isCurrentOrFutureDate } from './manualGuestBookingValidation';

/** DayPicker uses browser-local calendar dates, not UTC instants. */
function civilDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year, month, day] = value.split('-').map(Number);
  const result = new Date(year, month - 1, day, 12);
  return result.getFullYear() === year && result.getMonth() === month - 1 && result.getDate() === day ? result : undefined;
}
function dateValue(value: Date) {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}
export function BookingDatePicker({ value, today, disabled, open, onOpenChange, onChange }: { value: string; today: string; disabled: boolean; open: boolean; onOpenChange: (open: boolean) => void; onChange: (value: string) => void }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const id = useId();
  const minimum = civilDate(today)!;
  const selected = civilDate(value);
  function close() { restoreFocus.current = true; onOpenChange(false); }
  return <Field className="manual-guest-field"><FieldLabel htmlFor={`${id}-input`}>Appointment date (YYYY-MM-DD)</FieldLabel>
    <InputGroup className="manual-guest-date-control">
      <InputGroupInput id={`${id}-input`} value={value} maxLength={10} placeholder="YYYY-MM-DD" disabled={disabled} onChange={event => onChange(event.target.value)} aria-invalid={Boolean(value && !isCurrentOrFutureDate(value, today))} aria-describedby={value && !isCurrentOrFutureDate(value, today) ? `${id}-error` : undefined} />
      <InputGroupAddon align="inline-end"><Popover open={open} onOpenChange={(next, details) => { restoreFocus.current = !next && details.reason === 'escape-key'; onOpenChange(next); }} onOpenChangeComplete={next => { if (!next && restoreFocus.current) { restoreFocus.current = false; trigger.current?.focus(); } }}>
        <PopoverTrigger render={<InputGroupButton ref={trigger} type="button" variant="ghost" size="icon-sm" className="manual-guest-date-trigger" disabled={disabled} aria-label="Choose appointment date" />}>
          <IconCalendar aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent id={`${id}-popover`} align="end" className="manual-guest-date-popover" initialFocus={() => document.getElementById(`${id}-popover`)?.querySelector<HTMLButtonElement>('button[data-selected-single="true"]:not(:disabled), button[data-day]:not(:disabled)') || true} finalFocus={trigger}>
          <PopoverTitle className="vendor-visually-hidden">Choose appointment date</PopoverTitle>
          <Calendar mode="single" selected={selected} today={minimum} disabled={{ before: minimum }} defaultMonth={selected || minimum} onSelect={day => { if (day) { onChange(dateValue(day)); close(); } }} />
        </PopoverContent>
      </Popover></InputGroupAddon>
    </InputGroup>
    {value && !isCurrentOrFutureDate(value, today) ? <p id={`${id}-error`}>Enter today or a future date in YYYY-MM-DD format.</p> : null}
  </Field>;
}

import { useId, useRef } from 'react';
import { IconCalendar } from '@tabler/icons-react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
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
  const popup = useRef<HTMLDivElement>(null);
  const id = useId();
  const minimum = civilDate(today)!;
  const selected = civilDate(value);
  function close() { onOpenChange(false); requestAnimationFrame(() => trigger.current?.focus()); }
  return <div className="manual-guest-field"><label htmlFor={`${id}-input`}>Appointment date (YYYY-MM-DD)</label>
    <div className="manual-guest-date-control">
      <Input id={`${id}-input`} value={value} maxLength={10} placeholder="YYYY-MM-DD" disabled={disabled} onChange={event => onChange(event.target.value)} aria-invalid={Boolean(value && !isCurrentOrFutureDate(value, today))} aria-describedby={value && !isCurrentOrFutureDate(value, today) ? `${id}-error` : undefined} />
      <Popover open={open} onOpenChange={onOpenChange} modal="trap-focus">
        <PopoverTrigger render={<Button ref={trigger} type="button" variant="ghost" size="icon" disabled={disabled} aria-label="Choose appointment date" />}>
          <IconCalendar aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent ref={popup} align="end" className="manual-guest-date-popover" initialFocus={() => popup.current?.querySelector<HTMLButtonElement>('button[data-selected-single="true"]:not(:disabled), button[data-day]:not(:disabled)') || true} finalFocus={trigger}>
          <PopoverTitle className="vendor-visually-hidden">Choose appointment date</PopoverTitle>
          <Calendar mode="single" selected={selected} today={minimum} disabled={{ before: minimum }} defaultMonth={selected || minimum} onSelect={day => { if (day) { onChange(dateValue(day)); close(); } }} />
        </PopoverContent>
      </Popover>
    </div>
    {value && !isCurrentOrFutureDate(value, today) ? <p id={`${id}-error`}>Enter today or a future date in YYYY-MM-DD format.</p> : null}
  </div>;
}

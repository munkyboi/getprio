import { useEffect, useId, useRef, useState } from 'react';
import { format } from 'date-fns';
import { IconCalendar } from '@tabler/icons-react';
import { Button } from '../components/ui/button';
import { Calendar } from '../components/ui/calendar';

/** DayPicker uses browser-local calendar dates, not UTC instants. */
function civilDate(value: string) {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day, 12);
}
function dateValue(value: Date) {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}
export function BookingDatePicker({ value, today, disabled, onChange }: { value: string; today: string; disabled: boolean; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const day = panel.current?.querySelector<HTMLButtonElement>('button[data-selected-single="true"]:not(:disabled), button[data-day]:not(:disabled)');
      day?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const id = useId();
  const minimum = civilDate(today);
  const selected = value ? civilDate(value) : undefined;
  function close() { setOpen(false); trigger.current?.focus(); }
  return <div><span id={`${id}-label`}>Appointment date</span>
    <Button ref={trigger} type="button" variant="outline" disabled={disabled} aria-labelledby={`${id}-label ${id}-value`} aria-expanded={open} aria-controls={id} className="date-range-trigger" onClick={() => setOpen(current => !current)}>
      <IconCalendar aria-hidden="true" data-icon="inline-start" /><span id={`${id}-value`}>{selected ? format(selected, 'PPP') : 'Choose date'}</span>
    </Button>
    {open ? <div ref={panel} id={id} role="region" aria-label="Choose appointment date" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }}>
      <Calendar autoFocus mode="single" selected={selected} today={minimum} disabled={{ before: minimum }} defaultMonth={selected || minimum} onSelect={day => { if (day) { onChange(dateValue(day)); close(); } }} />
    </div> : null}
  </div>;
}

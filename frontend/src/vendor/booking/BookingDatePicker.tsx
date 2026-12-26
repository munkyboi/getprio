import { useRef, useState } from 'react';
import { VendorPortal } from '../portal';
import { format } from 'date-fns';
import { IconCalendar } from '@tabler/icons-react';
import { Button } from '../components/ui/button';
import { Calendar } from '../components/ui/calendar';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../components/ui/popover';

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
  const portalRef = useRef<HTMLDivElement>(null);
  const minimum = civilDate(today);
  const selected = value ? civilDate(value) : undefined;
  return <VendorPortal.Provider value={portalRef}><div ref={portalRef}><span id="booking-appointment-date-label">Appointment date</span>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button type="button" variant="outline" disabled={disabled} />} aria-labelledby="booking-appointment-date-label booking-appointment-date-value" className="date-range-trigger">
        <IconCalendar aria-hidden="true" data-icon="inline-start" /><span id="booking-appointment-date-value">{selected ? format(selected, 'PPP') : 'Choose date'}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="date-range-popover" initialFocus={false}><PopoverTitle className="vendor-visually-hidden">Choose appointment date</PopoverTitle>
        <Calendar autoFocus mode="single" selected={selected} today={minimum} disabled={{ before: minimum }} defaultMonth={selected || minimum} onSelect={day => { if (day) { onChange(dateValue(day)); setOpen(false); } }} />
      </PopoverContent>
    </Popover>
  </div></VendorPortal.Provider>;
}

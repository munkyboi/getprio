import { useEffect, useId, useState } from 'react';
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from '../components/ui/combobox';
import { Field, FieldLabel } from '../components/ui/field';
import { searchBookingCustomers, type VendorCustomerMatch } from '../../api/vendorDashboardBookings';

type Props = { token: string; tenantSlug: string; name: string; selected: VendorCustomerMatch | null; disabled: boolean; onName: (name: string) => void; onSelect: (customer: VendorCustomerMatch | null) => void };
export function BookingCustomerPicker({ token, tenantSlug, name, selected, disabled, onName, onSelect }: Props) {
  const id = useId();
  const [matches, setMatches] = useState<VendorCustomerMatch[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let active = true;
    setMatches([]); setError(false);
    if (selected || name.trim().length < 2) { setLoading(false); return () => { active = false; }; }
    setLoading(true);
    const timer = setTimeout(() => { searchBookingCustomers(token, tenantSlug, name.trim()).then(result => { if (active) setMatches(result.customers); }).catch(() => { if (active) setError(true); }).finally(() => { if (active) setLoading(false); }); }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [name, selected, token, tenantSlug]);
  const keys = matches.map(item => `${item.source}:${item.id}`);
  return <Field className="manual-guest-field"><FieldLabel htmlFor={id}>Customer name</FieldLabel>
    <Combobox items={keys} filter={null} value={selected ? `${selected.source}:${selected.id}` : null} inputValue={name} disabled={disabled} itemToStringLabel={(key: string) => matches.find(item => `${item.source}:${item.id}` === key)?.name || selected?.name || key}
      onInputValueChange={(value, details) => { if (details.reason === 'input-change') { onSelect(null); onName(value); } }}
      onValueChange={key => { const match = matches.find(item => `${item.source}:${item.id}` === key); if (match) { onSelect(match); onName(match.name); } else if (!key) onSelect(null); }}>
      <ComboboxInput className="manual-guest-customer-control" id={id} disabled={disabled} placeholder="Search customers or enter a guest name" />
      <ComboboxContent><ComboboxEmpty>{loading ? 'Searching…' : error ? 'Customer search unavailable. Continue as a guest.' : name.trim().length < 2 ? 'Enter at least two characters to search.' : 'No matching customers. Continue as a guest.'}</ComboboxEmpty><ComboboxList>{(key: string) => { const item = matches.find(match => `${match.source}:${match.id}` === key); return item ? <ComboboxItem key={key} value={key}>{item.name}{item.email ? ` · ${item.email}` : ''}{item.phone ? ` · ${item.phone}` : ''}{item.registered ? ' · Registered' : ''}</ComboboxItem> : null; }}</ComboboxList></ComboboxContent>
    </Combobox>{selected ? <p>Selected customer: {selected.name}. Edit the name to use a guest instead.</p> : null}
    {error ? <p role="status">Customer search is unavailable. You can still enter a guest.</p> : null}
  </Field>;
}

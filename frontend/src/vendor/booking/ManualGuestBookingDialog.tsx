import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { BookingSlotSummary, LocationServiceSummary, VendorServiceSummary } from '@shared';
import type { BookingCatalogV4, BookingResourceLeafV4, BookingServiceSelectionV4 } from '@shared/bookingSelectionV4';
import BookingSelectionEditorV4, { findBookingNamedMemberConflict, type BookingSelectionPresentationModel } from '../../components/BookingSelectionEditorV4';
import * as catalogApi from '../../api/vendorDashboardCatalog';
import * as bookingApi from '../../api/vendorDashboardBookings';
import { ApiError } from '../../api/client';
import { TaskDialog } from '../TaskDialog';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '../components/ui/input-group';
import { Card } from '../components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert';
import { IconArrowRight, IconCheck, IconColumns, IconPlus } from '@tabler/icons-react';
import { Checkbox } from '../components/ui/checkbox';
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '../components/ui/field';
import { ToggleGroup, ToggleGroupItem } from '../components/ui/toggle-group';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { completeSelection, isAmbiguousSubmissionStatus, isCurrentOrFutureDate, isFutureSlot } from './manualGuestBookingValidation';
import { dateInTimeZone } from './bookingCalendarDates';
import { BookingCustomerPicker } from './BookingCustomerPicker';
import { BookingDatePicker } from './BookingDatePicker';
import './manualGuestBooking.css';

interface Props { token: string; tenantSlug: string; locationSlug: string; locationId: string; locationName: string; timezone: string; onClose: () => void; onCreated: (booking: import('@shared').VendorBookingSummary) => void; }
function BookingChoice({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  const id = useId();
  return <Field orientation="horizontal"><Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} /><FieldLabel htmlFor={id}>{label}</FieldLabel></Field>;
}
function BookingNumberField({ label, value, min, max, step, disabled, onChange }: { label: string; value: number; min: number; max: number; step?: number; disabled?: boolean; onChange: (value: number) => void }) {
  const id = useId();
  const increment = step ?? 1;
  return <Field orientation="horizontal" className="manual-guest-number"><FieldLabel htmlFor={id}>{label}</FieldLabel><InputGroup className="manual-guest-stepper">
    <InputGroupAddon align="inline-start"><InputGroupButton type="button" aria-label={`Decrease ${label}`} disabled={disabled || value <= min} onClick={() => onChange(Math.max(min, value - increment))}>−</InputGroupButton></InputGroupAddon>
    <InputGroupInput id={id} type="number" value={value} min={min} max={max} step={step} disabled={disabled} onChange={event => onChange(Number(event.target.value))} />
    <InputGroupAddon align="inline-end"><InputGroupButton type="button" aria-label={`Increase ${label}`} disabled={disabled || value >= max} onClick={() => onChange(Math.min(max, value + increment))}>+</InputGroupButton></InputGroupAddon>
  </InputGroup></Field>;
}
function ServiceThumbnail({ imageUrl }: { name: string; imageUrl?: string }) {
  return <img className="manual-guest-service-image" data-fallback={!imageUrl || imageUrl.endsWith('/logo.svg')} src={imageUrl || '/logo.svg'} alt="" onError={event => { if (!event.currentTarget.src.endsWith('/logo.svg')) { event.currentTarget.dataset.fallback = 'true'; event.currentTarget.src = '/logo.svg'; } }} />;
}
function ResourceChoices({ model, services }: { model: BookingSelectionPresentationModel; services: VendorServiceSummary[] }) {
  const { catalog, value, disabled, executionMode } = model;
  return <div className="manual-guest-resources">{catalog.blockedServices?.map(service => <p role="status" key={service.id}>{service.name}: This service needs availability or pricing setup.</p>)}{catalog.services.map(service => {
    const root = value.find(item => item.serviceId === service.id);
    const resourceControls = (resource: BookingResourceLeafV4) => <>
        {service.assignment === 'automatic' ? <BookingNumberField label="Quantity" min={1} max={service.quantityMax} value={resource.quantity} disabled={disabled} onChange={quantity => model.updateResource(service.id, resource.resourceSelectionId, { ...resource, quantity })} /> : null}
        {service.duration.visible ? <BookingNumberField label="Duration count" min={service.duration.minCount} max={service.duration.maxCount} step={service.duration.stepCount} value={resource.durationCount} disabled={disabled} onChange={durationCount => model.updateResource(service.id, resource.resourceSelectionId, { ...resource, durationCount })} /> : null}
        {service.extras.map(option => {
          const extra = catalog.services.find(item => item.id === option.serviceId);
          if (!extra) return <p key={option.serviceId}>An extra needs setup.</p>;
          const selected = resource.extras.find(item => item.serviceId === extra.id);
          return <div key={extra.id}><BookingChoice label={`${extra.name}${option.required ? ' (required)' : ''}`} checked={Boolean(selected)} disabled={disabled || !extra.resourceReady} onChange={checked => model.toggleExtra(service.id, resource, extra, checked)} />
            {selected && extra.assignment === 'named' ? extra.resources.filter(member => member.enabled).map(member => {
              const ids = selected.resourceMemberIds || [];
              const checked = ids.includes(member.id);
              const occupied = !checked && model.isMemberOccupied(service.id, member.id);
              return <BookingChoice key={member.id} label={`${member.name}${occupied ? ' — already selected' : ''}`} checked={checked} disabled={disabled || occupied} onChange={isChecked => { const next = isChecked ? [...ids, member.id] : ids.filter(id => id !== member.id); model.updateExtra(service.id, resource, { ...selected, resourceMemberIds: next, quantity: next.length }); }} />;
            }) : null}
            {selected && extra.assignment === 'automatic' ? <BookingNumberField label="Quantity" min={1} max={extra.quantityMax} value={selected.quantity} disabled={disabled} onChange={quantity => model.updateExtra(service.id, resource, { ...selected, quantity })} /> : null}
            {selected && extra.duration.visible ? <BookingNumberField label="Duration count" min={extra.duration.minCount} max={extra.duration.maxCount} step={extra.duration.stepCount} value={selected.durationCount} disabled={disabled} onChange={durationCount => model.updateExtra(service.id, resource, { ...selected, durationCount })} /> : null}
          </div>;
        })}
      </>;
    return <Card key={service.id} className="manual-guest-service-card" data-selected={Boolean(root)}>
      <div className="manual-guest-service-heading"><ServiceThumbnail name={service.name} imageUrl={services.find(item => item.id === service.id)?.imageUrl} /><div className="manual-guest-service-copy"><strong>{service.name}</strong>{service.duration.visible && service.duration.baseMinutes > 0 ? <p>{service.duration.baseMinutes} min</p> : null}{service.manualPaymentRequired ? <p>Advance payment required; booking stays pending.</p> : null}</div><Button type="button" variant="ghost" size="icon" aria-label={`${root ? 'Remove' : 'Select'} ${service.name}`} aria-pressed={Boolean(root)} disabled={disabled || !service.resourceReady} onClick={() => model.toggleService(service, !root)}>{root ? <IconCheck aria-hidden="true" /> : <IconPlus aria-hidden="true" />}</Button></div>
      {!service.resourceReady ? <p>This service needs resource setup.</p> : null}
      {root && service.assignment === 'named' ? <div className="manual-guest-members"><p>Choose staff, rooms, or equipment</p>{service.resources.filter(member => member.enabled).map(member => {
        const resource = root.resources.find(item => item.resourceMemberId === member.id);
        const occupied = !resource && model.isMemberOccupied(service.id, member.id);
        return <div className="manual-guest-resource" data-selected={Boolean(resource)} key={member.id}><BookingChoice label={`${member.name}${occupied ? ' — already selected for another simultaneous service' : ''}`} checked={Boolean(resource)} disabled={disabled || occupied} onChange={selected => model.selectMembers(service,
          selected ? [...root.resources.map(item => item.resourceMemberId!).filter(Boolean), member.id] : root.resources.map(item => item.resourceMemberId!).filter(id => id && id !== member.id))} />{resource ? resourceControls(resource) : null}</div>;
      })}</div> : null}
      {root && service.assignment === 'automatic' ? root.resources.map(resource => <div className="manual-guest-resource" key={resource.resourceSelectionId}>{resourceControls(resource)}</div>) : null}
      {root && executionMode === 'parallel' ? <small>Selected resources run together.</small> : null}
    </Card>;
  })}</div>;
}
export function ManualGuestBookingDialog({ token, tenantSlug, locationSlug, locationId, locationName, timezone, onClose, onCreated }: Props) {
  const phoneId = useId(), emailId = useId(), slotId = useId();
  const [services, setServices] = useState<VendorServiceSummary[]>([]);
  const [assignments, setAssignments] = useState<LocationServiceSummary[]>([]);
  const [catalog, setCatalog] = useState<BookingCatalogV4 | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadVersion, setLoadVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [mode, setMode] = useState<'legacy' | 'resource'>('legacy');
  const [executionMode, setExecutionMode] = useState<'parallel' | 'sequential'>('parallel');
  const [selected, setSelected] = useState<string[]>([]);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [resourceSelections, setResourceSelections] = useState<BookingServiceSelectionV4[]>([]);
  const today = () => dateInTimeZone(new Date(), timezone);
  const [date, setDate] = useState(today);
  const defaultDate = useRef(date);
  const dateEdited = useRef(false);
  useEffect(() => {
    if (!dateEdited.current) { const current = dateInTimeZone(new Date(), timezone); defaultDate.current = current; setDate(current); }
  }, [timezone]);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [slots, setSlots] = useState<BookingSlotSummary[]>([]);
  const [slotsSearched, setSlotsSearched] = useState(false);
  const [slot, setSlot] = useState('');
  const [quote, setQuote] = useState<bookingApi.VendorGuestQuote | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [notifyByEmail, setNotifyByEmail] = useState(false);
  const [customer, setCustomer] = useState<bookingApi.VendorCustomerMatch | null>(null);
  const [retryPayload, setRetryPayload] = useState<bookingApi.VendorGuestInput | null>(null);
  const [requestKey] = useState(() => crypto.randomUUID());
  const version = useRef(0);
  const submitting = useRef(false);
  useEffect(() => {
    let active = true;
    setLoading(true); setError('');
    Promise.all([catalogApi.getServices(token, tenantSlug), catalogApi.getLocationServices(token, tenantSlug), bookingApi.getGuestResourceCatalog(token, tenantSlug, locationSlug)])
      .then(([serviceResult, assignmentResult, resourceCatalog]) => {
        if (!active) return;
        setServices(serviceResult.services); setAssignments(assignmentResult.locationServices); setCatalog(resourceCatalog);
        if (resourceCatalog.enabled && resourceCatalog.services.length) setMode('resource');
      }).catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Unable to load services.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; version.current++; };
  }, [token, tenantSlug, locationSlug, loadVersion]);
  const legacyServices = useMemo(() => services.filter(service => service.isActive && assignments.some(assignment => assignment.locationId === locationId && assignment.serviceId === service.id && assignment.isActive) && !catalog?.resourceServiceIds?.includes(service.id)), [services, assignments, locationId, catalog]);
  const selectableCatalog = catalog;
  const selectedServices = mode === 'resource' ? resourceSelections.map(root => catalog?.services.find(service => service.id === root.serviceId)?.slug || '').filter(Boolean) : selected;
  const conflict = mode === 'resource' ? findBookingNamedMemberConflict(selectableCatalog, resourceSelections, executionMode) : null;
  const ready = mode === 'resource' ? Boolean(selectableCatalog && completeSelection(selectableCatalog, resourceSelections, Boolean(conflict))) : selected.length > 0 && selected.every(slug => {
    const service = legacyServices.find(item => item.slug === slug); const quantity = quantities[slug] ?? 1;
    return Boolean(service && Number.isInteger(quantity) && quantity >= (service.bookingQuantityMin || 1) && quantity <= (service.bookingQuantityMax || 24));
  });
  const body = (): bookingApi.VendorGuestInput => ({ locationSlug, serviceSlug: selectedServices[0] || '', executionMode,
    bundleItems: selectedServices.map(serviceSlug => ({ serviceSlug, bookingQuantity: mode === 'legacy' ? quantities[serviceSlug] ?? 1 : 1 })),
    ...(mode === 'resource' ? { selectionContractVersion: 4, catalogVersion: catalog?.catalogVersion, serviceSelections: resourceSelections } : {}) });
  const locked = busy || Boolean(retryPayload);
  const invalidate = () => { version.current++; setSlots([]); setSlotsSearched(false); setSlot(''); setQuote(null); setError(''); setErrorCode(''); };
  const reportError = (reason: unknown, fallback: string) => { setError(reason instanceof Error ? reason.message : fallback); setErrorCode(reason instanceof ApiError ? reason.code || '' : ''); };
  const close = () => {
    if (datePickerOpen) { setDatePickerOpen(false); return; }
    if (busy) return;
    if ((name || phone || email || selected.length || resourceSelections.length || (dateEdited.current && date !== defaultDate.current)) && !window.confirm(retryPayload ? 'The appointment may have been created. Check bookings before starting another. Close this form?' : 'Discard this appointment?')) return;
    onClose();
  };
  async function findSlots() {
    if (!isCurrentOrFutureDate(date, today())) { invalidate(); setError('Choose today or a future date at this location.'); return; }
    const current = ++version.current; setBusy(true); setError(''); setErrorCode(''); setSlots([]); setSlotsSearched(false); setSlot(''); setQuote(null);
    try { const result = await bookingApi.getGuestSlots(token, tenantSlug, { ...body(), date }, mode === 'resource'); if (current === version.current) { setSlots(result.slots.filter(item => isFutureSlot(String(item.startAt)))); setSlotsSearched(true); } }
    catch (reason) { if (current === version.current) reportError(reason, 'Unable to find available times.'); }
    finally { if (current === version.current) setBusy(false); }
  }
  async function review() {
    if (!isCurrentOrFutureDate(date, today()) || !isFutureSlot(slot)) { invalidate(); setError('The selected time has passed. Find available times again.'); return; }
    const current = ++version.current; setBusy(true); setError(''); setErrorCode(''); setQuote(null);
    try { const result = await bookingApi.getGuestQuote(token, tenantSlug, { ...body(), scheduledStartAt: slot }, mode === 'resource'); if (current === version.current) { if (!isCurrentOrFutureDate(date, today()) || !isFutureSlot(slot)) { invalidate(); setBusy(false); setError('The selected time has passed. Find available times again.'); } else setQuote(result); } }
    catch (reason) { if (current === version.current) reportError(reason, 'Unable to review the price.'); }
    finally { if (current === version.current) setBusy(false); }
  }
  async function submit() {
    if (submitting.current || (!retryPayload && (!quote || !name.trim()))) return;
    if (!retryPayload && (!isCurrentOrFutureDate(date, today()) || !isFutureSlot(slot))) { invalidate(); setError('The selected time has passed. Find available times again.'); return; }
    const payload = retryPayload || { ...body(), scheduledStartAt: slot, customerName: name.trim(), ...(customer ? { customerRecord: { source: customer.source, id: customer.id } } : { customerPhone: phone.trim(), customerEmail: email.trim() }), notifyByEmail: Boolean((customer ? customer.email : email.trim()) && notifyByEmail), reviewedQuote: quote!, requestKey };
    submitting.current = true; setBusy(true); setError(''); setErrorCode('');
    try { const result = await bookingApi.createGuestBooking(token, tenantSlug, payload); onCreated(result.booking); }
    catch (reason) {
      if (retryPayload || isAmbiguousSubmissionStatus(reason instanceof ApiError ? reason.status : null, reason instanceof ApiError ? reason.code : undefined)) setRetryPayload(payload);
      else { setRetryPayload(null); if (reason instanceof ApiError && reason.code === 'BOOKING_PRICE_CHANGED') setQuote(null); }
      reportError(reason, 'Unable to create the appointment.');
    }
    finally { submitting.current = false; setBusy(false); }
  }
  const formatTime = (value: string | Date) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: timezone, timeZoneName: 'short' }).format(new Date(value));
  const dialogDescription = `Create a booking at ${locationName}. Bookings requiring advance payment stay pending until payment is verified.`;
  return <TaskDialog opened onClose={close} busy={busy} localOverlayRoot title="Create new booking" description={dialogDescription} bodyOverlay={conflict && executionMode === 'parallel' && !conflict.sameService ? <Alert variant="warning" className="manual-guest-conflict"><AlertTitle>Resource already selected</AlertTitle><AlertDescription>{conflict.memberName} is selected for more than one simultaneous service. Choose a different resource or switch to Back-to-back.</AlertDescription></Alert> : null} className="manual-guest-dialog"
    footer={<><Button type="button" variant="outline" onClick={close} disabled={busy}>Cancel</Button><Button type="button" onClick={() => void submit()} disabled={busy || (!retryPayload && (!quote || !name.trim()))}>{busy ? 'Working…' : retryPayload ? 'Retry appointment' : 'Create appointment'}</Button></>}>
    <FieldGroup className="manual-guest-fields">
      <p className="manual-guest-intro" aria-hidden="true">{dialogDescription}</p>
      {loading ? <p role="status">Loading services…</p> : null}
      {error ? <p className="manual-guest-error" role="alert">{error}{retryPayload ? ' Retry before starting another appointment.' : ''}</p> : null}
      {retryPayload ? <p role="status">The result is uncertain. Retry the same appointment or check bookings before starting another.</p> : null}
      {errorCode === 'BOOKING_CATALOG_CHANGED' && !retryPayload ? <Button type="button" variant="outline" onClick={() => { invalidate(); setResourceSelections([]); setSelected([]); setCatalog(null); setLoadVersion(value => value + 1); }}>Refresh services and choose again</Button> : null}
      {!loading && !catalog ? <Button type="button" variant="outline" onClick={() => setLoadVersion(value => value + 1)}>Retry loading services</Button> : null}
      {!loading && catalog ? <>
        {catalog.enabled && catalog.services.length && legacyServices.length ? <FieldSet variant="outlined"><FieldLegend>Service type</FieldLegend><ToggleGroup aria-label="Service type" variant="workspace" value={[mode]} onValueChange={values => { const next = values[0]; if ((next === 'resource' || next === 'legacy') && next !== mode) { invalidate(); setMode(next); } }}><ToggleGroupItem value="resource" disabled={locked}>Resource services</ToggleGroupItem><ToggleGroupItem value="legacy" disabled={locked}>Other services</ToggleGroupItem></ToggleGroup></FieldSet> : null}
        {selectedServices.length > 1 || (mode === 'resource' && resourceSelections.reduce((count, root) => count + root.resources.length, 0) > 1) || executionMode === 'sequential' ? <FieldSet variant="outlined"><FieldLegend>How should services run?</FieldLegend><ToggleGroup aria-label="How should services run?" className="manual-guest-timing" value={[executionMode]} onValueChange={values => { const next = values[0]; if ((next === 'parallel' || next === 'sequential') && next !== executionMode) { invalidate(); setExecutionMode(next); } }}><ToggleGroupItem value="parallel" disabled={locked}><IconColumns aria-hidden="true" /><span><strong>In parallel</strong><small>Services start together.</small></span>{executionMode === 'parallel' ? <IconCheck aria-hidden="true" /> : null}</ToggleGroupItem><ToggleGroupItem value="sequential" disabled={locked}><IconArrowRight aria-hidden="true" /><span><strong>Back-to-back</strong><small>Services run one after another.</small></span>{executionMode === 'sequential' ? <IconCheck aria-hidden="true" /> : null}</ToggleGroupItem></ToggleGroup></FieldSet> : null}
        {mode === 'resource' && resourceSelections.length > 0 && !ready && !(conflict && executionMode === 'parallel' && !conflict.sameService) ? <p role="status">Complete each selected resource and extra, including valid quantities and duration counts.</p> : null}
        {mode === 'resource' && selectableCatalog ? <><p>Choose services and resources. Reservations are checked when the booking is created. Services requiring advance payment remain pending until verified.</p><BookingSelectionEditorV4 catalog={selectableCatalog} value={resourceSelections} executionMode={executionMode} disabled={locked} renderPresentation={model => <ResourceChoices model={model} services={services} />} onChange={value => { invalidate(); setResourceSelections(value); }} /></> : <div className="manual-guest-resources"><strong>Services</strong>{legacyServices.length ? legacyServices.map(service => { const chosen = selected.includes(service.slug); return <Card key={service.id} className="manual-guest-service-card" data-selected={chosen}><div className="manual-guest-service-heading"><ServiceThumbnail name={service.name} imageUrl={service.imageUrl} /><div className="manual-guest-service-copy"><strong>{service.name}</strong><p>{service.durationMinutes > 0 ? `${service.durationMinutes} min · ` : ''}{new Intl.NumberFormat(undefined, { style: 'currency', currency: service.currency }).format((assignments.find(item => item.locationId === locationId && item.serviceId === service.id)?.priceAmountCents ?? service.priceAmountCents) / 100)}</p>{service.manualPaymentRequired ? <p>Advance payment required; booking stays pending.</p> : null}</div><Button type="button" variant="ghost" size="icon" aria-label={`${chosen ? 'Remove' : 'Select'} ${service.name}`} aria-pressed={chosen} disabled={locked} onClick={() => { invalidate(); if (!chosen) setQuantities(current => ({ ...current, [service.slug]: current[service.slug] ?? service.bookingQuantityMin ?? 1 })); setSelected(current => chosen ? current.filter(slug => slug !== service.slug) : [...current, service.slug]); }}>{chosen ? <IconCheck aria-hidden="true" /> : <IconPlus aria-hidden="true" />}</Button></div>{chosen && service.allowBookingQuantity ? <BookingNumberField label={service.bookingQuantityLabel || 'Quantity'} min={service.bookingQuantityMin || 1} max={service.bookingQuantityMax || 24} value={quantities[service.slug] ?? 1} disabled={locked} onChange={quantity => { invalidate(); setQuantities(current => ({ ...current, [service.slug]: quantity })); }} /> : null}</Card>; }) : <p>No other services are available at this location.</p>}</div>}


        <BookingDatePicker today={today()} value={date} open={datePickerOpen} onOpenChange={setDatePickerOpen} onChange={value => { dateEdited.current = true; invalidate(); setDate(value); }} disabled={locked} />
        <Button type="button" variant="outline" disabled={locked || !ready || !isCurrentOrFutureDate(date, today())} onClick={() => void findSlots()}>Find available times</Button>
        {slotsSearched && !slots.some(item => item.isAvailable) ? <p role="status">No available times for this date and selection.</p> : null}
        {slots.length ? <Field><FieldLabel htmlFor={slotId}>Available time</FieldLabel><Select value={slot || null} disabled={locked} onValueChange={value => { setSlot(value || ''); setQuote(null); setError(''); setErrorCode(''); }}><SelectTrigger id={slotId} className="manual-guest-select"><SelectValue placeholder="Choose a time">{slot ? formatTime(slot) : null}</SelectValue></SelectTrigger><SelectContent align="start" alignItemWithTrigger={false} className="manual-guest-time-options"><SelectGroup>{slots.filter(item => item.isAvailable && isFutureSlot(String(item.startAt))).map(item => <SelectItem key={String(item.startAt)} value={String(item.startAt)}>{formatTime(item.startAt)}</SelectItem>)}</SelectGroup></SelectContent></Select></Field> : null}
        <BookingCustomerPicker token={token} tenantSlug={tenantSlug} name={name} selected={customer} disabled={locked} onName={setName} onSelect={value => { setCustomer(value); setNotifyByEmail(false); }} />
        {customer ? <p>{customer.email || 'No email'} · {customer.phone || 'No phone number'}</p> : <><Field><FieldLabel htmlFor={phoneId}>Phone number (optional)</FieldLabel><Input id={phoneId} type="tel" autoComplete="tel" value={phone} maxLength={30} onChange={event => setPhone(event.target.value)} disabled={locked} /></Field><Field><FieldLabel htmlFor={emailId}>Email address (optional)</FieldLabel><Input id={emailId} type="email" autoComplete="email" value={email} maxLength={254} onChange={event => { setEmail(event.target.value); setNotifyByEmail(false); }} disabled={locked} /></Field>{email.trim() ? <p>A one-time invitation to sign up will be sent if this email is not registered.</p> : null}</>}
        {(customer ? customer.email : email.trim()) ? <BookingChoice label="Send booking email" checked={notifyByEmail} disabled={locked} onChange={setNotifyByEmail} /> : null}
        <Button type="button" variant="outline" disabled={locked || !slot || !name.trim()} onClick={() => void review()}>Review price</Button>
        {quote ? <div className="manual-guest-review" role="status"><strong>{quote.paymentRequired ? 'Pending until payment is verified' : 'Booking to confirm · unpaid'}</strong><p>{selectedServices.map(slug => services.find(service => service.slug === slug)?.name || slug).join(', ')}</p><p>{date} · {formatTime(slot)}</p><p>{new Intl.NumberFormat(undefined, { style: 'currency', currency: quote.contractVersion === 4 ? quote.currency : quote.lines[0]?.currency || 'PHP' }).format(quote.totalCents / 100)}</p><p>Contact details are not verified. Booking email is sent only if selected.</p></div> : null}
      </> : null}
    </FieldGroup>
  </TaskDialog>;
}

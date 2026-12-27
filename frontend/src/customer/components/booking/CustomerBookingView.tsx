import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "../shadcn/collapsible";
import { Card } from "../ui";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "../shadcn/input-group";
import { Alert } from "../shadcn/alert";
import { ToggleGroup, ToggleGroupItem } from "../shadcn/toggle-group";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../shadcn/tabs";
import { Field, FieldGroup, FieldLabel } from "../shadcn/field";
import { Textarea } from "../shadcn/textarea";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { CustomerDrawer, CustomerDrawerClose, CustomerDrawerContent, CustomerDrawerTitle, CustomerDrawerDescription, CustomerDrawerBody } from "../shadcn/drawer";
import {
  ArrowLeft as IconArrowLeft,
  Check as IconCheck,
  Info as IconInfoCircle,
  Layers as IconLayers,
  ListOrdered as IconListOrdered,
  Minus as IconMinus,
  Plus as IconPlus,
  Circle as IconCircle,
  CircleCheck as IconCircleCheck,
  LoaderCircle as IconLoaderCircle,
  ChevronDown as IconChevronDown,
  CalendarClock as IconCalendarClock,
  Mail as IconMail,
  Phone as IconPhone,
  X as IconX,
} from "lucide-react";
import type { BookingRequestPresentationModel } from "../../../pages/BookingRequestPage";
import {
  formatDisplayTime,
  formatBookingScheduleTimeRange,
  formatBookingScheduleDate,
} from "../../../utils/dates";
import {
  formatPhilippineMobileNumber,
  normalizePhilippineMobileNumber,
} from "../../../utils/phones";
import { Button, Input } from "../ui";
import { ResponsiveDrawer } from "../vendor/ResponsiveDrawer";
import { BookingCalendar, BookingSelect } from "./BookingFields";
import { CustomerOtpField } from "../security/CustomerOtpField";
import { CustomerBookingServiceDetailsContext, useLocationServiceDetails } from "./CustomerBookingServiceDetailsContext";
export function getVisibleBookingSlots<T>(currentSlots: T[], previousSlots: T[], loading: boolean): T[] {
  return loading && previousSlots.length > 0 ? previousSlots : currentSlots;
}
export function blockBookingSubmissionDuringRefresh(slotsLoading:boolean,event?:Pick<FormEvent<HTMLFormElement>,"preventDefault">):boolean {
  if(!slotsLoading)return false;
  event?.preventDefault();
  return true;
}
export function canContinueBooking({slotsLoading,submitting,hasCatalog,hasVendorServices,hasSelectedSlot,hasSelectedService,resourceQuoteReady=true}:{slotsLoading:boolean;submitting:boolean;hasCatalog:boolean;hasVendorServices:boolean;hasSelectedSlot:boolean;hasSelectedService:boolean;resourceQuoteReady?:boolean}):boolean {
  return !slotsLoading&&!submitting&&hasCatalog&&hasVendorServices&&hasSelectedSlot&&hasSelectedService&&resourceQuoteReady;
}
export function shouldShowStandaloneSelectedTime(hasSelectedTime:boolean,hasResourceSchedulePreview:boolean):boolean {
  return hasSelectedTime&&!hasResourceSchedulePreview;
}
export function getBookingSummarySelectionLabel(resourceMode:boolean,resourceSelectionCount:number,serviceCount:number):string {
  const count=resourceMode?resourceSelectionCount:serviceCount;
  if(count<=0)return resourceMode?"Choose services":"No services selected";
  return resourceMode?`${count} ${count===1?"selection":"selections"}`:`${count} ${count===1?"service":"services"}`;
}
export function getBookingSummaryTotalLabel(resourceMode:boolean,formattedServiceTotal:string,quoteStatus:"idle"|"loading"|"ready"|"error"|"conflict"="idle"):string {
  if(!resourceMode)return formattedServiceTotal;
  if(quoteStatus==="ready")return formattedServiceTotal;
  if(quoteStatus==="loading")return "Calculating price…";
  if(quoteStatus==="error")return "Price unavailable";
  if(quoteStatus==="conflict")return "Change selection to see price";
  return "Complete selections to see price";
}
type CustomerBookingSlot = BookingRequestPresentationModel["slots"][number];
export function CustomerBookingAvailabilityHeader({refreshing}:{refreshing:boolean}) {
  return <div className="customer-booking-times-header"><h2>Available times</h2>{refreshing?<p className="customer-booking-refresh-status" role="status" aria-live="polite"><IconLoaderCircle aria-hidden="true"/><span>Updating</span></p>:null}</div>;
}
export function CustomerBookingSlots({slots,loading,hasPreviousSlots,locked,selectedSlot,onSelect}:{slots:CustomerBookingSlot[];loading:boolean;hasPreviousSlots:boolean;locked:boolean;selectedSlot:CustomerBookingSlot|null;onSelect:(slot:CustomerBookingSlot)=>void}) {
  const refreshing=loading&&hasPreviousSlots;
  if(loading&&!refreshing)return null;
  return <div className="customer-booking-slots" role="group" aria-label="Available start times" aria-busy={loading} aria-disabled={refreshing}>
    {slots.length?slots.map(slot=><Button key={String(slot.startAt)} type="button" variant="outline" disabled={locked||loading||!slot.isAvailable} aria-pressed={selectedSlot===slot} onClick={()=>onSelect(slot)}><span>{formatDisplayTime(slot.startAt)}</span></Button>):<p>No available times for this date.</p>}
  </div>;
}
type ResourceScheduleSegment = BookingRequestPresentationModel["resourceScheduleSegments"][number];
export function CustomerResourceSchedulePreview({mode,segments}:{mode:"parallel"|"sequential";segments:ResourceScheduleSegment[]}) {
  return <div className="customer-booking-schedule-preview" role="status" aria-live="polite">
    <div className="customer-booking-schedule-preview-heading"><span className="customer-booking-schedule-preview-icon">{mode==="parallel"?<IconLayers aria-hidden="true"/>:<IconListOrdered aria-hidden="true"/>}</span><div><strong>{mode==="parallel"?"Services start together":"Back-to-back schedule"}</strong><p>{mode==="parallel"?"Your selected services share a start time.":"Each service starts when the previous one finishes."}</p></div></div>
    <ol className="customer-booking-resource-schedule-list">{segments.map((segment,index)=><li key={`${segment.label}-${index}`}><span className="customer-booking-resource-schedule-name"><span className="customer-booking-resource-order">{index+1}</span><span>{segment.label}</span></span><span className="customer-booking-time-badge">{formatBookingScheduleTimeRange(segment.startsAt,segment.endsAt)}</span></li>)}</ol>
  </div>;
}
function BookingServiceThumbnail({ imageUrl, name }: { imageUrl?: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const focusInfo = () => window.requestAnimationFrame(() => {
    container.current?.closest(".booking-service-main")?.querySelector<HTMLButtonElement>(".booking-service-actions [data-slot=sheet-trigger]")?.focus();
  });
  return <div ref={container} className="booking-service-thumbnail">
    {imageUrl && (!failed || open) ? <ResponsiveDrawer title={`View ${name} image`} triggerVariant="ghost" open={open} onOpenChange={next => { setOpen(next); if (!next && failed) focusInfo(); }} trigger={<img src={imageUrl} alt="" onError={event => { const focused = document.activeElement === event.currentTarget.closest("button"); setFailed(true); if (!open && focused) focusInfo(); }} />}>
      <img className="customer-service-expanded-image" src={imageUrl} alt={name} onError={event => { if (event.currentTarget.getAttribute("src") !== "/logo.svg") event.currentTarget.src = "/logo.svg"; event.currentTarget.alt = "Image unavailable"; }} />
    </ResponsiveDrawer> : <img src="/logo.svg" alt="" />}
  </div>;
}
const amount = (cents: number, currency = "PHP") =>
  new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(cents / 100);
export function getResourceQuoteRowAmountLabel(amountCents: number | null, currency: string, status: BookingRequestPresentationModel["resourceQuoteStatus"]): string {
  if (amountCents !== null) return amount(amountCents, currency);
  if (status === "loading") return "Calculating…";
  if (status === "conflict") return "Change selection to see price";
  if (status === "error") return "Price unavailable";
  return "Complete selections";
}
export function CustomerResourceSchedulingOptions({selectedServiceCount,executionMode,visitDurationMinutes,selectionIncomplete,locked,onChange}:Readonly<{selectedServiceCount:number;executionMode:"parallel"|"sequential";visitDurationMinutes:number;selectionIncomplete:boolean;locked:boolean;onChange:(value:"parallel"|"sequential")=>void}>) {
  return <Card className="booking-scheduling-panel booking-timing-options">
    <h2>How would you like to schedule your visit?</h2>
    <p>If you book more than one service, choose whether they start together or one after another.</p>
    <ToggleGroup className="customer-timing-toggle-group" value={[executionMode]} onValueChange={(values) => { if (values[0] === "parallel" || values[0] === "sequential") onChange(values[0]); }}>
      <ToggleGroupItem type="button" value="parallel" disabled={locked}><IconLayers /><span><strong>In parallel</strong><small>Services start together. Your visit lasts as long as the longest service.</small></span>{executionMode === "parallel" ? <IconCircleCheck /> : <IconCircle />}</ToggleGroupItem>
      <ToggleGroupItem type="button" value="sequential" disabled={locked}><IconListOrdered /><span><strong>Back-to-back</strong><small>Services run one after another. Each starts when the previous one ends.</small></span>{executionMode === "sequential" ? <IconCircleCheck /> : <IconCircle />}</ToggleGroupItem>
    </ToggleGroup>
    {selectedServiceCount > 1 && !selectionIncomplete && visitDurationMinutes > 0 ? <p className="customer-booking-duration-summary">{visitDurationMinutes} minute{visitDurationMinutes === 1 ? "" : "s"} total · {executionMode === "parallel" ? "In parallel" : "Back-to-back"}</p> : null}
  </Card>;
}
type AccountContact = BookingRequestPresentationModel["accountContact"];
export function getBookingContactFields(contact: AccountContact) {
  return { name: !contact?.name.trim(), email: !contact?.email.trim(), phone: !contact };
}
export function CustomerBookingAccountContact({ contact }: { contact: NonNullable<AccountContact> }) {
  const name = contact.name.trim();
  const email = contact.email.trim();
  const phone = contact.phone.trim();
  if (!name && !email && !phone) return null;
  return <div className="customer-booking-account-contact" role="group" aria-label="Customer contact details">
    <h3>Contact</h3>
    {name ? <p className="customer-booking-account-name">{name}</p> : null}
    {email ? <p><IconMail aria-hidden="true"/><span className="customer-sr-only">Email: </span><span>{email}</span></p> : null}
    {phone ? <p><IconPhone aria-hidden="true"/><span className="customer-sr-only">Mobile: </span><span>{formatPhilippineMobileNumber(phone)}</span></p> : null}
  </div>;
}
export function CustomerBookingSummaryServices({ rows }: {
  rows: Array<{ key: string; name: string; detail: string }>;
}) {
  if (!rows.length) return null;
  return <div className="customer-booking-summary-services">
    <h3>Services</h3>
    <ul role="list">{rows.map(row => <li key={row.key}><span>{row.name}</span><span>{row.detail}</span></li>)}</ul>
  </div>;
}
export function CustomerBookingView({
  model: m,
}: {
  model: BookingRequestPresentationModel;
}) {
  const [verificationOpen, setVerificationOpen] = useState(Boolean(m.otp));
  const serviceDetails = useLocationServiceDetails(m.resourceMode ? m.vendor?.slug : undefined, m.selectedLocationSlug);
  const submitRef = useRef<HTMLButtonElement>(null);
  const visibleSlots = m.slotsCurrentScope?m.slots:[];
  const refreshingSlots = m.slotsLoading && visibleSlots.length > 0;
  const selectedSlot = m.slotsLoading||!m.slotsCurrentScope ? null : m.selectedSlot;
  const hasResourceSchedulePreview=Boolean(m.resourceMode&&m.resourceSelectionCount>1&&selectedSlot&&m.resourceScheduleSegments.length);
  useEffect(() => {
    if (m.otp) setVerificationOpen(true);
    else setVerificationOpen(false);
  }, [m.otp, m.otp?.otpId]);
  const submitWhenSlotsReady=(event?:FormEvent<HTMLFormElement>)=>{
    if(blockBookingSubmissionDuringRefresh(m.slotsLoading,event))return;
    void m.handleSubmit(event);
  };
  const locked = Boolean(m.otp) || m.submitting;
  const resourceQuoteReady=m.resourceQuoteStatus==="ready"&&m.resourceQuoteTotalCents!==null;
  const resourceQuoteTotal=resourceQuoteReady?amount(m.resourceQuoteTotalCents!,m.resourceQuoteCurrency):"";
  const total = getBookingSummaryTotalLabel(m.resourceMode,m.resourceMode?resourceQuoteTotal:amount(m.payableAmountCents),m.resourceQuoteStatus);
  const selectionSummary = getBookingSummarySelectionLabel(m.resourceMode,m.resourceSelectionCount,m.selectedBundleServices.length);
  const canContinue = !m.slotsError&&canContinueBooking({slotsLoading:m.slotsLoading,submitting:m.submitting,hasCatalog:Boolean(m.resourceCatalog),hasVendorServices:Boolean(m.vendor?.services.length),hasSelectedSlot:Boolean(selectedSlot),hasSelectedService:Boolean(m.resourceMode?m.resourceQuoteRows.length:m.selectedBundleServices.length),resourceQuoteReady:!m.resourceMode||resourceQuoteReady});
  const contactFields = getBookingContactFields(m.accountContact);
  const back = m.backToVendorPath;
  return (
    <section className="customer-booking-page">
      <div className="customer-booking-back">
        <Button
          variant="outline"
          size="icon"
          aria-label="Back to vendor"
          render={<Link to={back} />}
        >
          <IconArrowLeft />
        </Button>
      </div>
      <header className="customer-booking-title">
        <h1>Plan your visit</h1>
      </header>
      <p className="customer-booking-subtitle">
        {m.vendor?.name} ·{" "}
        {
          m.locationOptions.find(
            (item) => item.value === m.selectedLocationSlug,
          )?.label
        }
      </p>
      {m.error ? (
        <Alert className="customer-vendor-error" role="alert">
          <IconInfoCircle />
          {m.error}
        </Alert>
      ) : null}
      <form id="customer-booking-form" onSubmit={submitWhenSlotsReady}><FieldGroup className="customer-shadcn-field-group">
        {m.locationOptions.length > 1 || !m.selectedLocationSlug ? <Field className="customer-shadcn-field"><FieldLabel className="customer-field">Location<BookingSelect label="Location" value={m.selectedLocationSlug} onChange={m.setSelectedLocationSlug} options={m.locationOptions} disabled={locked || m.submitting} /></FieldLabel></Field> : null}
        <Tabs className="customer-booking-tabs" value={m.resourceBooking ? "resources" : "services"} onValueChange={(value) => { if (value) m.changeBookingType(value === "resources"); }}>
        {m.showBookingTypeTabs ? (
          <>
          <TabsList className="customer-booking-type customer-segmented-tabs" aria-label="Booking type">
            <TabsTrigger value="resources" disabled={locked}>
              Services
            </TabsTrigger>
            <TabsTrigger value="services" disabled={locked}>
              Other services
            </TabsTrigger>
          </TabsList>
          <p>Choose a service with staff, rooms, or equipment, or browse other services.</p>
          </>
        ) : null}
        {m.resourceMode ? <CustomerResourceSchedulingOptions selectedServiceCount={m.resourceSelectedServiceCount} executionMode={m.resourceExecutionMode} visitDurationMinutes={m.resourceVisitDurationMinutes} selectionIncomplete={m.resourceSelectionIncomplete} locked={locked} onChange={m.changeResourceExecutionMode} /> : null}
        {!m.resourceMode ? (
          <Card className="booking-scheduling-panel booking-timing-options">
            <h2>How would you like to schedule your visit?</h2>
            <p>If you book more than one service, choose whether they start together or one after another.</p>
            <ToggleGroup className="customer-timing-toggle-group" value={[m.executionMode]} onValueChange={(values) => { if (values[0] === "parallel" || values[0] === "sequential") m.changeExecutionMode(values[0]); }}><ToggleGroupItem type="button" value="parallel" disabled={locked}><IconLayers /><span><strong>In parallel</strong><small>Services start together. Your visit lasts as long as the longest service.</small></span>{m.executionMode === "parallel" ? <IconCircleCheck /> : <IconCircle />}</ToggleGroupItem>
            <ToggleGroupItem type="button" value="sequential" disabled={locked}><IconListOrdered /><span><strong>Back-to-back</strong><small>Services run one after another. Each starts when the previous one ends.</small></span>{m.executionMode === "sequential" ? <IconCircleCheck /> : <IconCircle />}</ToggleGroupItem></ToggleGroup>
          </Card>
        ) : null}
        <TabsContent value={m.resourceBooking ? "resources" : "services"}>
        <section className="customer-booking-services">
          <h2>Services</h2>
          {m.resourceMode
            ? <CustomerBookingServiceDetailsContext.Provider value={serviceDetails}>{m.resourceEditor}</CustomerBookingServiceDetailsContext.Provider>
            : m.locationServices
                .filter(
                  (service) =>
                    !m.resourceCatalog?.enabled ||
                    !m.resourceCatalog.resourceServiceSlugs?.includes(
                      service.slug,
                    ),
                )
                .map((service) => {
                  const imageUrl = service.imageUrl;
                  const selected = m.selectedBundleServiceSlugs.includes(
                      service.slug,
                    ),
                    quantity = m.getBundleItemQuantity(service),
                    bounds = m.getBundleItemBounds(service);
                  return (
                    <Card
                      className="customer-card booking-service-card booking-ordinary-service" data-slot="card"
                      data-selected={selected}
                      key={service.slug}
                    >
                      <div className="booking-service-main">
                        <BookingServiceThumbnail key={imageUrl || "fallback"} imageUrl={imageUrl} name={service.name} />
                        <div className="booking-service-copy">
                          <strong>{service.name}</strong>
                          <p>
                            {service.durationMinutes} min · {service.priceDisplay || "Price confirmed by vendor"}
                          </p>
                        </div>
                        <div className="booking-service-actions">
                        <ResponsiveDrawer
                          title={service.name}
                          triggerVariant="ghost"
                          trigger={
                            <>
                              <IconInfoCircle />
                              <span className="customer-sr-only">
                                About {service.name}
                              </span>
                            </>
                          }
                        >
                          <p>
                            {service.description ||
                              "Ask the vendor for service details."}
                          </p>
                        </ResponsiveDrawer>
                        <Button type="button" variant="ghost" size="icon" disabled={locked} aria-label={`${selected ? "Remove" : "Select"} ${service.name}`} aria-pressed={selected} onClick={() => m.selectServices(selected ? m.selectedBundleServiceSlugs.filter((slug) => slug !== service.slug) : [...m.selectedBundleServiceSlugs, service.slug])}>{selected ? <IconCheck /> : <IconPlus />}</Button>
                        </div>
                      </div>
                      {selected && service.allowBookingQuantity ? (
                        <div className="booking-service-units booking-unit-control">
                          <span>{service.bookingQuantityLabel || "Units"}</span>
                          <InputGroup className="booking-unit-stepper">
                            <InputGroupAddon align="inline-start"><InputGroupButton type="button"
                              variant="ghost"
                              size="icon-sm"
                              disabled={locked || quantity <= bounds.min}
                              aria-label={`Decrease ${service.name}`}
                              onClick={() =>
                                m.updateServiceQuantity(service, quantity - 1)
                              }
                            >
                              <IconMinus />
                            </InputGroupButton></InputGroupAddon>
                            <InputGroupInput readOnly value={quantity} aria-label={`${service.name} quantity`} />
                            <InputGroupAddon align="inline-end"><InputGroupButton type="button"
                              variant="ghost"
                              size="icon-sm"
                              disabled={locked || quantity >= bounds.max}
                              aria-label={`Increase ${service.name}`}
                              onClick={() =>
                                m.updateServiceQuantity(service, quantity + 1)
                              }
                            >
                              <IconPlus />
                            </InputGroupButton></InputGroupAddon>
                          </InputGroup>
                        </div>
                      ) : null}
                    </Card>
                  );
                })}
        </section>
        </TabsContent>
        </Tabs>
        {!m.resourceCatalog ? (
          m.catalogError ? <div role="status"><p>Services are unavailable.</p><Button type="button" variant="outline" onClick={m.retryResourceCatalog}>Try again</Button></div> : <p role="status">Loading services…</p>
        ) : !m.resourceMode && !m.locationServices.length ? (
          <p role="status">
            This vendor has not published bookable services yet.
          </p>
        ) : null}
        {m.resourceCatalog && m.catalogError ? <Alert className="customer-booking-warning" role="status"><span>The service list could not be updated. Showing the last available details.</span> <Button type="button" variant="link" onClick={m.retryResourceCatalog}>Try again</Button></Alert> : null}
        {m.resourceSelectionIncomplete ? <Alert className="customer-booking-warning" role="status">Finish selecting staff, rooms, or equipment for each service, including required add-ons, to see available times.</Alert> : null}
        {m.resourceSelectionError ? <Alert className="customer-booking-warning" role="alert">{m.resourceSelectionError}</Alert> : null}
        {m.resourceMode&&m.resourceQuoteStatus==="conflict" ? <Alert className="customer-booking-warning" role="alert">{m.resourceQuoteError}</Alert> : null}
        {m.resourceMode&&m.resourceQuoteStatus==="error" ? <Alert className="customer-booking-warning" role="alert"><span>{m.resourceQuoteError||"Could not calculate the current price."}</span> <Button type="button" variant="link" className="customer-booking-quote-retry" onClick={m.retryResourceQuote}>Try again</Button></Alert> : null}
        {!m.resourceMode ? (
          <p>{m.bundleVisitDurationMinutes} minute visit{m.selectedBundleServices.length > 1 ? ` · ${m.executionMode === "parallel" ? "In parallel" : "Back-to-back"}` : ""}</p>
        ) : null}
        <Field className="customer-booking-field">
          <FieldLabel>Date</FieldLabel>
          <BookingCalendar
            value={m.bookingDate}
            onChange={m.setBookingDate}
            disabled={locked}
          />
        </Field>
        <section>
          <CustomerBookingAvailabilityHeader refreshing={refreshingSlots}/>
          <p role={m.slotsLoading&&!refreshingSlots?"status":undefined}>{m.slotsLoading && !refreshingSlots ? "Loading available times…" : m.slotIntervalLabel}</p>
          {m.slotsError ? <Alert className="customer-booking-warning" role="status"><span>{m.slotsNeedCatalogRefresh ? "Service details changed. Update services and available times." : "Available times could not be updated. Recheck before booking."}</span> <Button type="button" variant="link" onClick={m.retrySlots}>Try again</Button></Alert> : null}
          {
          m.selectedSlotStartAt &&
          !selectedSlot &&
          !m.slotsLoading ? (
            <Alert className="customer-booking-warning" role="alert">
              Your selected time no longer fits. Your services and duration
              counts are kept. Choose another start time.
            </Alert>
          ) : null}
          {m.resourceMode && m.resourceQuoteStatus === "conflict"
            ? <p><output>Change the overlapping selection to see available times.</output></p>
            : <CustomerBookingSlots slots={visibleSlots} loading={m.slotsLoading} hasPreviousSlots={refreshingSlots} locked={locked} selectedSlot={selectedSlot} onSelect={slot=>m.setSelectedSlotStartAt(String(slot.startAt))}/>}
          {shouldShowStandaloneSelectedTime(Boolean(selectedSlot),hasResourceSchedulePreview) ? <p className="booking-selected-time">{formatBookingScheduleTimeRange(selectedSlot!.startAt,selectedSlot!.endAt)}</p> : null}
        </section>
        {hasResourceSchedulePreview ? <CustomerResourceSchedulePreview mode={m.resourceExecutionMode} segments={m.resourceScheduleSegments}/> : null}
        {contactFields.name ? <Field className="customer-booking-field">
          <FieldLabel htmlFor="booking-customer-name">Name</FieldLabel>
          <Input
            id="booking-customer-name"
            autoComplete="name"
            required
            disabled={locked}
            value={m.customerName}
            onChange={(event) => m.setCustomerName(event.target.value)}
          />
        </Field> : null}
        {contactFields.email ? <Field className="customer-booking-field">
          <FieldLabel htmlFor="booking-customer-email">Email</FieldLabel>
          <Input
            id="booking-customer-email"
            type="email"
            autoComplete="email"
            disabled={locked}
            value={m.customerEmail}
            onChange={(event) => m.setCustomerEmail(event.target.value)}
          />
        </Field> : null}
        {contactFields.phone ? <Field className="customer-booking-field">
          <FieldLabel htmlFor="booking-customer-phone">Mobile number (optional)</FieldLabel>
          <Input
            id="booking-customer-phone"
            inputMode="numeric"
            autoComplete="tel"
            placeholder="(0917) 123-4567"
            disabled={locked}
            value={formatPhilippineMobileNumber(m.customerPhone)}
            onChange={(event) =>
              m.setCustomerPhone(
                normalizePhilippineMobileNumber(event.target.value),
              )
            }
          />
        </Field> : null}
        <Field className="customer-booking-field">
          <FieldLabel htmlFor="booking-notes">Notes (optional)</FieldLabel>
          <Textarea
            id="booking-notes"
            data-slot="textarea"
            disabled={locked}
            value={m.notes}
            onChange={(event) => m.setNotes(event.target.value)}
          />
        </Field>
        <Collapsible className="customer-booking-summary">
          <CollapsibleTrigger type="button" className="customer-collapse-trigger">
            <span className="customer-collapse-label">
              Booking summary
              <IconChevronDown aria-hidden="true" />
            </span>
            <strong>{total}</strong>
          </CollapsibleTrigger><CollapsibleContent keepMounted>
          {m.accountContact ? <CustomerBookingAccountContact contact={m.accountContact}/> : null}
          <p className="customer-booking-summary-schedule">
            <IconCalendarClock aria-hidden="true"/>
            <span>{selectedSlot
              ? `${formatBookingScheduleDate(selectedSlot.startAt)} · ${formatBookingScheduleTimeRange(selectedSlot.startAt, selectedSlot.endAt)}`
              : "Choose an available time"}</span>
          </p>
          <CustomerBookingSummaryServices rows={m.resourceMode
            ? m.resourceQuoteRows.map(row => ({ key: row.serviceId, name: row.serviceName, detail: getResourceQuoteRowAmountLabel(row.amountCents, row.currency, m.resourceQuoteStatus) }))
            : m.selectedBundleServices.map(service => ({ key: service.slug, name: service.name, detail: `${m.getBundleItemQuantity(service)} ${service.bookingQuantityLabel || "units"}` }))}/>
        </CollapsibleContent></Collapsible>
      </FieldGroup></form>
      <footer className="customer-booking-footer">
        <div>
          <strong>
            {selectionSummary} ·{" "}
            {total}
          </strong>
          <p>{m.resourceMode ? "The price for these service and duration selections will be confirmed by the vendor before payment." : "Your request is subject to vendor confirmation. Required payment is reviewed manually."}</p>
        </div>
        <Button
          ref={submitRef}
          type={m.otp ? "button" : "submit"}
          form="customer-booking-form"
          disabled={!canContinue}
          onClick={m.otp ? () => setVerificationOpen(true) : undefined}
        >
          {m.submitting
            ? "Processing…"
            : m.otp
              ? "Continue verification"
              : "Verify email to continue"}
        </Button>
      </footer>
      <CustomerDrawer
        open={verificationOpen && Boolean(m.otp)}
        onOpenChange={(next, details) => {
          if (!next && m.submitting) details.cancel();
          else setVerificationOpen(next);
        }}
      >
          <CustomerDrawerContent
            className="customer-booking-verification"
            finalFocus={submitRef}
          >
            <header>
              <div>
                <CustomerDrawerTitle>Verify your email</CustomerDrawerTitle>
                <CustomerDrawerDescription>Enter the code sent to {m.otp?.deliveryTarget}.</CustomerDrawerDescription>
              </div>
              <CustomerDrawerClose
                render={
                  <Button type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Close verification"
                  />
                }
              >
                <IconX />
              </CustomerDrawerClose>
            </header>
            <CustomerDrawerBody>
              <form id="customer-booking-verify" onSubmit={submitWhenSlotsReady}>
                <CustomerOtpField
                  label="Email verification code"
                  name="booking-email-code"
                  value={m.otpCode}
                  onChange={m.setOtpCode}
                  onVerify={() => m.handleSubmit()}
                  verificationKey={m.otp?.otpId ?? ""}
                  autoFocus
                  required
                  error={m.error || undefined}
                  disabled={m.submitting}
                />
                <Button
                  type="button"
                  variant="ghost"
                  disabled={m.submitting || m.resendSecondsRemaining > 0}
                  onClick={() => void m.resendOtp()}
                >
                  {m.resendOtpLabel}
                </Button>
              </form>
            </CustomerDrawerBody>
            <footer className="customer-drawer-footer">
              <Button
                type="submit"
                form="customer-booking-verify"
                disabled={m.submitting || m.slotsLoading || m.otpCode.length !== 6}
              >
                {m.submitting ? "Processing…" : "Verify and submit booking"}
              </Button>
              <CustomerDrawerClose disabled={m.submitting} render={<Button type="button" variant="outline" />}>Cancel verification</CustomerDrawerClose>
            </footer>
          </CustomerDrawerContent>
      </CustomerDrawer>
    </section>
  );
}

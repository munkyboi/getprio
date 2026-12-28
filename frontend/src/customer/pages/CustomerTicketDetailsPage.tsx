import { customerArrivalPassAvailable, customerArrivalPassShouldClose, customerTicketStatus } from "../utils/customerTicketStatus";
import { CustomerArrivalCode, CustomerArrivalStatus, CustomerLoading, CustomerRegistrationForm } from "../components/CustomerFallbackPresentations";
import { CardHeader, CardTitle, CardDescription, Separator, CardContent } from "../components/ui";
import { Field, FieldLabel } from "../components/shadcn/field";
import { CustomerDialog } from "../components/details/CustomerDialog";
import { customerTicketBack } from "../components/account/ticketOrigin";
import { useEffect, useId, useRef, useState, type MouseEvent, type RefObject } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import {
  Info as IconInfoCircle,
  QrCode as IconQrcode,
  RefreshCw as IconRefresh,
  Star as IconStar,
  Mail as IconMail,
} from "lucide-react";
import JoinedQueuePage, {
  type JoinedQueuePresentationModel,
} from "../../pages/JoinedQueuePage";
import RegisterCustomerPage, { type CustomerRegistrationPresentationModel, type CustomerRegistrationState } from "../../pages/RegisterCustomerPage";
import { formatBookingScheduleDateTime, toTimestamp, type DateInput } from "../../utils/dates";
import { Alert, Button, Card, Textarea, ToggleGroup, ToggleGroupItem } from "../components/ui";
import {
  CustomerError,
  CustomerPage,
  StatusBadge,
} from "../components/account/CustomerPage";
import { BusinessMedia } from "../components/details/BusinessMedia";
import { resolveCustomerBusinessMedia } from "../../utils/vendorTheme";
import { ControlledDrawer } from "../components/details/ControlledDrawer";
import servedWatermark from "../assets/ticket-served-stamp.png";

type TicketModel = JoinedQueuePresentationModel;
type TicketSnapshot = NonNullable<TicketModel["snapshot"]>;
type FocusTicket = TicketSnapshot["focusTicket"] | undefined;
type TicketStatus = ReturnType<typeof customerTicketStatus>;
type OpenRegistration = (state: CustomerRegistrationState, trigger: HTMLAnchorElement) => void;
type ServiceSummary = { servicedLabel: string; durationLabel: string; message: string };

function ticketAlertIntent(status: TicketStatus) {
  if (status.key === "served") return "success";
  if (status.key === "called") return "warning";
  return "info";
}

function TicketNotices({ model: m, ticket, status, statusAnchor }: Readonly<{
  model: TicketModel;
  ticket: FocusTicket;
  status: TicketStatus;
  statusAnchor: RefObject<HTMLDivElement | null>;
}>) {
  const showQueueState = ["waiting", "called", "confirmed", "in_service"].includes(status.key)
    && m.queueState.label !== "Open";

  return <>
    {ticket ? <Alert data-intent={ticketAlertIntent(status)} role="status" aria-live="polite"><IconInfoCircle /><div ref={statusAnchor} tabIndex={-1}><strong>{status.label}</strong><p>{status.message}</p></div></Alert> : null}
    {showQueueState ? <Alert data-intent="info"><IconInfoCircle /><div><strong>{m.queueState.label}</strong><p>{m.queueState.message}</p></div></Alert> : null}
    {m.emailDeliveryFallback ? <Alert data-intent="info"><IconInfoCircle />Follow live updates on this page. Email updates are not confirmed for this ticket.</Alert> : null}
  </>;
}

function formatRecordedDuration(start: DateInput, end: DateInput): string {
  const elapsed = toTimestamp(end) - toTimestamp(start);
  if (!Number.isFinite(elapsed) || elapsed < 0) return "Not available";

  const totalMinutes = Math.floor(elapsed / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const hoursLabel = `${hours} ${hours === 1 ? "hour" : "hours"}`;
  const minutesLabel = `${minutes} ${minutes === 1 ? "min" : "mins"}`;
  if (!hours) return minutesLabel;
  return minutes ? `${hoursLabel} ${minutesLabel}` : hoursLabel;
}

function ticketRows(model: TicketModel, ticket: FocusTicket, served: boolean, {
  waitingPosition,
  displayWait,
  showServiceEstimate,
  hasServiceSummary,
}: {
  waitingPosition: number | null;
  displayWait: number | null | undefined;
  showServiceEstimate: boolean;
  hasServiceSummary: boolean;
}): [string, string][] {
  const joined = formatBookingScheduleDateTime(ticket?.joinedAt) || "Not available";
  if (ticket?.status === "served") {
    return [
      ["Joined", joined],
      ["Served", formatBookingScheduleDateTime(ticket.servedAt) || formatBookingScheduleDateTime(ticket.serviceEndedAt) || "Not available"],
      ["Queue waiting time", formatRecordedDuration(ticket.joinedAt, ticket.serviceStartedAt)],
      ["Service time", formatRecordedDuration(ticket.serviceStartedAt, ticket.serviceEndedAt)],
    ];
  }
  let position = "Not available";
  if (served) position = "--";
  else if (ticket?.position != null) position = `#${ticket.position}`;
  const waitingCount = model.snapshot?.stats.waitingCount;
  const waitingNow = waitingCount != null ? String(waitingCount) : "Not available";
  const rows: [string, string][] = [["Joined", joined]];
  if (!hasServiceSummary) {
    rows.push(["Position", position], ["Estimated wait", displayWait != null ? `${displayWait} min` : "Not available"]);
  }
  if (showServiceEstimate) {
    const minutes = waitingPosition === null ? null : ticket?.estimatedServiceMinutes;
    const serviceEstimate = typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0
      ? `${minutes} min`
      : "Not available";
    rows.push(["Estimated service time", serviceEstimate]);
  }
  rows.push(["Waiting now", served ? "--" : waitingNow], ["Location", model.locationName]);
  return rows;
}

function TicketQueueStatus({ snapshot, displayWait, peopleAhead, serviceSummary }: Readonly<{
  snapshot: TicketSnapshot;
  displayWait: number | null | undefined;
  peopleAhead: number | null;
  serviceSummary: ServiceSummary | null;
}>) {
  const peopleAheadLabel = peopleAhead === 0 ? "You're next in line" : peopleAhead ?? "Unavailable";
  return <section className="ticket-native-status" aria-label="Current queue">
    <div>{serviceSummary ? <>
      <dl>
        <div><dt>Serviced</dt><dd>{serviceSummary.servicedLabel}</dd></div>
        <div><dt>Service duration</dt><dd>{serviceSummary.durationLabel}</dd></div>
      </dl>
      <p>{serviceSummary.message}</p>
    </> : <>
      <dl>
        <div><dt>Estimated wait</dt><dd>{displayWait != null ? `${displayWait} min` : "Unavailable"}</dd></div>
        <div><dt>People ahead</dt><dd>{peopleAheadLabel}</dd></div>
      </dl>
      <p>Currently serving <strong>{snapshot.current?.ticketNumber || snapshot.stats.currentTicketNumber || "--"}</strong></p>
    </>}</div>
  </section>;
}

function TicketPassCard({ model: m, snapshot: s, ticket: t, status, onContact }: Readonly<{
  model: TicketModel;
  snapshot: TicketSnapshot;
  ticket: FocusTicket;
  status: TicketStatus;
  onContact: () => void;
}>) {
  const skipped = t?.status === "skipped";
  const served = t?.status === "served" || skipped;
  const completed = t?.status === "served" || t?.serviceOutcome === "completed";
  const position = t?.position;
  const waitingPosition = status.key === "waiting" && typeof position === "number" && Number.isSafeInteger(position) && position > 0
    ? position
    : null;
  const peopleAhead = waitingPosition === null ? null : waitingPosition - 1;
  const showServiceEstimate = status.key === "waiting" && !t?.journey && (s.location?.queueType || "simple") === "simple";
  const hideWaitEstimate = served || t?.status === "pending_carry_over" || (showServiceEstimate && waitingPosition === null);
  const displayWait = hideWaitEstimate ? null : t?.estimatedWaitMinutes;
  const inService = status.key === "in_service";
  const startedAt = toTimestamp(t?.serviceStartedAt);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!inService || !Number.isFinite(startedAt)) return;

    const observedAt = Date.now();
    setNow(observedAt);
    if (startedAt > observedAt) return;

    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [inService, startedAt]);

  const validStart = Number.isFinite(startedAt) && startedAt <= now;
  let serviceSummary: ServiceSummary | null = null;
  if (inService) {
    serviceSummary = {
      servicedLabel: (validStart && formatBookingScheduleDateTime(startedAt)) || "Not available",
      durationLabel: formatRecordedDuration(startedAt, now),
      message: "You are currently being served.",
    };
  } else if (status.key === "called") {
    const counterName = typeof t?.serviceCounterName === "string" ? t.serviceCounterName.trim() : "";
    serviceSummary = {
      servicedLabel: "--",
      durationLabel: "--",
      message: counterName ? `Please show your confirmation QR at ${counterName}.` : "Please show your confirmation QR to staff.",
    };
  } else if (status.key === "confirmed") {
    serviceSummary = { servicedLabel: "--", durationLabel: "--", message: "Your service will begin shortly." };
  }
  const rows = ticketRows(m, t, served, {
    waitingPosition, displayWait, showServiceEstimate, hasServiceSummary: serviceSummary !== null,
  });
  const theme = resolveCustomerBusinessMedia(
    s?.publicBoardTheme?.theme,
    s?.businessProfileTheme?.theme,
  );
  return <Card className="ticket-native-pass">
    <div className="ticket-native-first">
      <div className="customer-detail-hero-wrap"><BusinessMedia theme={theme} name={m.businessName} /><div className="customer-detail-hero-actions"><Button variant="ghost" size="icon" aria-label="Contact vendor" onClick={onContact}><IconMail aria-hidden="true" /></Button><Button variant="ghost" render={<Link to={m.vendorDetailsPath} />}>View vendor</Button></div></div>
      <CardHeader data-slot="card-header"><div className="row-between"><CardTitle data-slot="card-title">{m.businessName}</CardTitle><StatusBadge status={status.label}/></div><CardDescription data-slot="card-description">{m.locationName}</CardDescription></CardHeader>
      <Separator data-slot="separator" className="ticket-native-heading-divider"/>
      <CardContent data-slot="card-content"><div className="ticket-native-person"><div><span>Ticket number</span><strong className="ticket-number">{t?.ticketNumber || "Not available"}</strong></div><Separator orientation="vertical" data-slot="separator"/><div><span>Customer</span><strong>{t?.customerDisplayName || t?.customerName || "Not available"}</strong></div></div></CardContent>
    </div>
    <div className="booking-detail-seam ticket-native-seam" aria-hidden="true"/>
    <section className="ticket-native-body" data-completed={t?.status === "served" || undefined}>
      {t?.status === "served" ? <img className="ticket-served-watermark" src={servedWatermark} alt="" aria-hidden="true" /> : null}
      <dl className="ticket-native-fields">{rows.map(([label,value]) => <div key={label}><dt>{label}</dt><dd className={served && (label === "Position" || label === "Waiting now") ? "customer-ticket-muted-value" : undefined}>{value}</dd></div>)}
      {m.linkedBookingReference ? <div><dt>Booking reference</dt><dd>{m.customerAuthenticated && t?.linkedBookingId ? <Link to={`/account/bookings/${encodeURIComponent(t.linkedBookingId)}`}>{m.linkedBookingReference}</Link> : m.linkedBookingReference}</dd></div> : null}</dl>
      {!skipped && (!completed || serviceSummary) ? <TicketQueueStatus snapshot={s} displayWait={displayWait}
        peopleAhead={peopleAhead} serviceSummary={serviceSummary} /> : null}
    </section>
  </Card>;
}

function ticketRatingAction(model: TicketModel, outlined = false) {
  const submitted = model.customerAuthenticated && Boolean(model.queueRatingStatus?.rating);
  return <Button variant={outlined ? "outline" : "default"}
    disabled={!submitted && (!model.customerAuthenticated || !model.queueRatingStatus?.eligible)}
    onClick={() => model.setQueueRatingOpen(true)}>
    <IconStar />{submitted ? "View submitted review" : "Rate vendor"}
  </Button>;
}

function TicketActions({ model: m, ticket: t, status, showQrAction, arrivalPassAvailable, refreshButton, openQr, onRegister }: Readonly<{
  model: TicketModel;
  ticket: FocusTicket;
  status: TicketStatus;
  showQrAction: boolean;
  arrivalPassAvailable: boolean;
  refreshButton: RefObject<HTMLButtonElement | null>;
  openQr: () => void;
  onRegister?: OpenRegistration;
}>) {
  const skipped = t?.status === "skipped";
  const served = t?.status === "served" || skipped;
  const completed = t?.status === "served" || t?.serviceOutcome === "completed";
  const terminal = ["served", "skipped", "cancelled", "expired", "unserved", "service_interrupted"].includes(status.key);
  const showJoinAgain = terminal && (m.canJoinAgain || served);
  const showStickyActions = (served && !skipped) || m.canCancelTicket || showQrAction;
  let joinAgain = null;
  if (showJoinAgain) {
    joinAgain = m.canJoinAgain
      ? <Button variant="outline" render={<Link to={m.joinPath} />}>Join again</Button>
      : <Button variant="outline" disabled>Join again</Button>;
  }
  let primaryAction = null;
  if (served) {
    primaryAction = ticketRatingAction(m);
  } else if (m.canCancelTicket) {
    primaryAction = <Button variant="outline" onClick={() => m.setCancelConfirmOpen(true)}>Cancel ticket</Button>;
  }
  function openRegistration(event: MouseEvent<HTMLAnchorElement>) {
    if (!onRegister || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    onRegister(m.registrationState, event.currentTarget);
  }

  return <>
    <div className="customer-detail-refresh customer-ticket-secondary-actions"><Button ref={refreshButton} variant="outline" disabled={served} onClick={() => window.location.reload()}><IconRefresh />Refresh ticket</Button>{joinAgain}</div>
    <div className="customer-action-row">
      {completed && !served && m.customerAuthenticated && (m.queueRatingStatus?.rating || m.queueRatingStatus?.eligible) ? ticketRatingAction(m, true) : null}
    </div>
    {t && m.guestRegistrationAvailable ? <p className="customer-ticket-registration">
      Still not a member of GetPrio?{" "}
      <Link to="/register/customer" state={m.registrationState} aria-haspopup="dialog" onClick={openRegistration}>Create an account now</Link>
    </p> : null}
    {showStickyActions ? <div className="customer-action-row customer-detail-sticky-actions customer-detail-primary-actions customer-ticket-primary-actions">{primaryAction}{showQrAction ? <Button disabled={!arrivalPassAvailable} onClick={openQr}><IconQrcode />Show QR pass</Button> : null}</div> : null}
  </>;
}

function TicketContactDrawer({ snapshot: s, open, onOpenChange }: Readonly<{
  snapshot: TicketSnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const email = s.location?.contactEmail || s.tenant.contactEmail;
  const phone = s.location?.contactPhone || s.tenant.contactPhone;
  return <ControlledDrawer title="Contact vendor" open={open} onOpenChange={onOpenChange}>
    <div className="customer-page-stack">
      {email ? <a href={`mailto:${email}`}>Email vendor</a> : null}
      {phone ? <a href={`tel:${phone}`}>Call vendor</a> : null}
      {!email && !phone ? <p>Contact details are not available. Please contact the business directly.</p> : null}
    </div>
  </ControlledDrawer>;
}

function TicketCancellationDrawers({ model: m }: Readonly<{ model: TicketModel }>) {
  return <>
    <ControlledDrawer title="Cancel this ticket?" open={m.cancelConfirmOpen} busy={m.cancelSubmitting} onOpenChange={m.setCancelConfirmOpen} footer={<><Button disabled={m.cancelSubmitting} onClick={() => void m.handleCancelTicket()}>Confirm cancel</Button><Button variant="outline" disabled={m.cancelSubmitting} onClick={() => m.setCancelConfirmOpen(false)}>Keep ticket</Button></>}>
      <div className="customer-page-stack">
        <Alert data-intent="warning"><IconInfoCircle />Cancelling removes your place in today’s queue. Joining again may give you a new position.</Alert>
        {m.error ? <CustomerError error={m.error} /> : null}
      </div>
    </ControlledDrawer>
    <ControlledDrawer title="Unable to cancel ticket" open={m.cancelErrorModalOpen} onOpenChange={m.setCancelErrorModalOpen}>
      <CustomerError error="We could not verify that this ticket belongs to you." />
    </ControlledDrawer>
  </>;
}

function TicketRatingDrawer({ model: m }: Readonly<{ model: TicketModel }>) {
  const submittedReview = m.customerAuthenticated ? m.queueRatingStatus?.rating : null;
  const [composingReview, setComposingReview] = useState(false);
  const [hoveredRating, setHoveredRating] = useState<number | null>(null);
  const reviewContainer = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!m.queueRatingOpen) return;
    const textarea = reviewContainer.current?.querySelector("textarea");
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 200)}px`;
  }, [m.queueRatingOpen, m.queueRatingComment]);
  const reviewLength = Array.from(m.queueRatingComment).length;
  return <ControlledDrawer
    title={submittedReview ? "Your submitted review" : `Rate ${m.businessName}`}
    open={m.customerAuthenticated && m.queueRatingOpen}
    busy={m.queueRatingSubmitting}
    onOpenChange={m.setQueueRatingOpen}
    footer={submittedReview ? undefined : <Button disabled={!m.queueRatingStars || m.queueRatingSubmitting || composingReview || reviewLength > 500} onClick={() => void m.handleSubmitQueueRating()}>Submit rating</Button>}
  >
    {submittedReview ? <div className="customer-page-stack">
      <div className="customer-rating-stars" role="img" aria-label={`${submittedReview.stars} out of 5 stars`}>
        {[1, 2, 3, 4, 5].map(star => <IconStar key={star} data-filled={star <= submittedReview.stars} aria-hidden="true" />)}
      </div>
      {submittedReview.comment ? <p>{submittedReview.comment}</p> : null}
      {submittedReview.created_at && Number.isFinite(Date.parse(submittedReview.created_at))
        ? <p>Submitted {new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(submittedReview.created_at))}</p>
        : null}
      {submittedReview.vendor_reply ? <p><strong>Vendor reply:</strong> {submittedReview.vendor_reply}</p> : null}
    </div> : <div className="customer-page-stack">
      <p>Share a public rating for your completed visit.</p>
      <div className="customer-ticket-rating-display" onPointerLeave={() => setHoveredRating(null)}>
        <ToggleGroup className="customer-ticket-rating-stars" aria-label="Rating" value={m.queueRatingStars ? [String(m.queueRatingStars)] : []} onValueChange={(values) => { setHoveredRating(null); const star = Number(values[0]); if (star >= 1 && star <= 5) m.setQueueRatingStars(star); }}>
          {[1, 2, 3, 4, 5].map(star => <ToggleGroupItem type="button" size="lg" className="customer-ticket-rating-star" key={star} value={String(star)} aria-label={`${star} ${star === 1 ? "star" : "stars"}`} onFocus={() => setHoveredRating(null)} onPointerEnter={(e) => { if (e.pointerType === "mouse") setHoveredRating(star); }}>
            <IconStar aria-hidden="true" color={star <= (hoveredRating ?? m.queueRatingStars) ? "var(--customer-primary)" : "var(--muted)"} fill={star <= (hoveredRating ?? m.queueRatingStars) ? "var(--customer-primary)" : "none"} />
          </ToggleGroupItem>)}
        </ToggleGroup>
        <span className="customer-ticket-rating-number" aria-hidden="true">{(hoveredRating ?? m.queueRatingStars).toFixed(1)}</span>
      </div>
      <Field className="customer-shadcn-field"><div className="customer-review-header"><FieldLabel htmlFor="queue-review">Your review (optional)</FieldLabel><small id="queue-review-count">{reviewLength} / 500</small></div>
        <div ref={reviewContainer}><Textarea id="queue-review" className="customer-review-textarea" rows={2} value={m.queueRatingComment} aria-describedby="queue-review-count" onCompositionStart={() => setComposingReview(true)} onCompositionEnd={(e) => { setComposingReview(false); m.setQueueRatingComment(Array.from(e.currentTarget.value).slice(0, 500).join("")); }} onChange={(e) => m.setQueueRatingComment(composingReview || (e.nativeEvent as InputEvent).isComposing ? e.target.value : Array.from(e.target.value).slice(0, 500).join(""))} /></div>
      </Field>
    </div>}
  </ControlledDrawer>;
}
export function TicketView({ model: m, onRegister }: Readonly<{ model: JoinedQueuePresentationModel; onRegister?: OpenRegistration }>) {
  const [params] = useSearchParams();
  const back = m.customerAuthenticated
    ? customerTicketBack(params.get("from"))
    : m.backLink;
  const [qr, setQr] = useState(false);
  const [contact, setContact] = useState(false);
  const s = m.snapshot,
    t = s?.focusTicket;
  const [qrTicket, setQrTicket] = useState<string | null>(null);
  const qrTrigger = useRef<HTMLElement | null>(null);
  const refreshButton = useRef<HTMLButtonElement | null>(null);
  const statusAnchor = useRef<HTMLDivElement | null>(null);
  const ticketStatus = customerTicketStatus(t);
  const showQrAction = ticketStatus.key === "called";
  const arrivalPassAvailable = showQrAction && customerArrivalPassAvailable(t);
  const openQr = () => {
    if (!t?.id || !arrivalPassAvailable) return;
    setQrTicket(String(t.id));
    qrTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQr(true);
  };
  useEffect(() => {
    if (qr && (!arrivalPassAvailable || customerArrivalPassShouldClose(qrTicket, t))) {
      setQrTicket(null);
      setQr(false);
      window.requestAnimationFrame(() => {
        if (qrTrigger.current instanceof HTMLButtonElement && qrTrigger.current.isConnected && !qrTrigger.current.disabled) qrTrigger.current.focus();
        else if (refreshButton.current && !refreshButton.current.disabled) refreshButton.current.focus();
        else statusAnchor.current?.focus();
      });
    }
  }, [qr, qrTicket, t, arrivalPassAvailable]);
  return (
    <CustomerPage title="Ticket details" back={back}>
      {m.error ? <CustomerError error={m.error} retry={() => window.location.reload()} /> : null}
      {!s ? <p><output>Loading ticket…</output></p> : <>
        <TicketNotices model={m} ticket={t} status={ticketStatus} statusAnchor={statusAnchor} />
        <TicketPassCard model={m} snapshot={s} ticket={t} status={ticketStatus} onContact={() => setContact(true)} />
        <TicketActions model={m} ticket={t} status={ticketStatus} showQrAction={showQrAction}
          arrivalPassAvailable={arrivalPassAvailable} refreshButton={refreshButton} openQr={openQr} onRegister={onRegister} />
        <CustomerDialog
          title="Your arrival pass"
          open={qr && arrivalPassAvailable && Boolean(t && qrTicket === String(t.id))}
          onOpenChange={(open) => { setQr(open); if (!open) setQrTicket(null); }}
        >
          {m.ticketBarcode}
        </CustomerDialog>
        <TicketContactDrawer snapshot={s} open={contact} onOpenChange={setContact} />
      </>}
      <TicketCancellationDrawers model={m} />
      <TicketRatingDrawer model={m} />
    </CustomerPage>
  );
}
function TicketRegistrationDrawer({ model, open, onOpenChange, onClosed, finalFocus }: Readonly<{
  model: CustomerRegistrationPresentationModel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onClosed: () => void;
  finalFocus: RefObject<HTMLAnchorElement | null>;
}>) {
  const formId = useId();
  const [discard, setDiscard] = useState(false);
  const { isDirty, isSubmitting } = model.form.formState;
  return <>
    <ControlledDrawer
      title="Create your Customer account"
      description="Sign up to save this ticket to your account."
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(visible) => { if (!visible) onClosed(); }}
      finalFocus={finalFocus}
      canClose={() => {
        if (model.accountCreated || !isDirty) return true;
        setDiscard(true);
        return false;
      }}
      busy={isSubmitting}
      containFocus
      footer={model.accountCreated ? undefined : <Button
        form={formId}
        type="submit"
        disabled={isSubmitting || model.checkingUsername}
      >{isSubmitting ? "Creating account…" : "Create account"}</Button>}
    >
      <div className="customer-page-stack"><CustomerRegistrationForm model={model} formId={formId} /></div>
    </ControlledDrawer>
    <CustomerDialog
      title="Discard unsaved changes?"
      description="Your account details have not been saved."
      open={discard}
      onOpenChange={setDiscard}
      footer={<>
        <Button variant="outline" onClick={() => setDiscard(false)}>Keep editing</Button>
        <Button onClick={() => { setDiscard(false); onOpenChange(false); }}>Discard changes</Button>
      </>}
    />
  </>;
}

export default function CustomerTicketDetailsPage() {
  const location = useLocation();
  const [registration, setRegistration] = useState<CustomerRegistrationState | null>(null);
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const [ticketRefreshRevision, setTicketRefreshRevision] = useState(0);
  const registrationTrigger = useRef<HTMLAnchorElement | null>(null);
  const register: OpenRegistration = (state, trigger) => {
    registrationTrigger.current = trigger;
    setRegistration(state);
    setRegistrationOpen(true);
  };
  const ticketPath = `${location.pathname}${location.search}${location.hash}`;

  return (
    <>
      <JoinedQueuePage
        ticketRefreshRevision={ticketRefreshRevision}
        renderArrivalCode={CustomerArrivalCode}
        renderArrivalStatus={(message) => <CustomerArrivalStatus message={message} />}
        renderPresentation={(model) => <TicketView key={model.snapshot?.focusTicket?.id || "loading"} model={model} onRegister={register} />}
        renderUnavailable={(error, back) => (
          <CustomerPage title="Ticket details" back={back}>
            <CustomerError error={error} retry={() => window.location.reload()} />
          </CustomerPage>
        )}
        renderPendingPayment={(m) => (
          <CustomerPage title="Confirming payment" back={m.back}>
            {m.error ? (
              <CustomerError error={m.error} />
            ) : (
              <Alert data-intent="info">
                <IconInfoCircle />
                {m.pending
                  ? "Payment confirmation is still pending."
                  : "We are checking your payment and loading your ticket."}
              </Alert>
            )}
            <Button disabled={m.busy} onClick={() => window.location.reload()}>
              Refresh payment status
            </Button>
          </CustomerPage>
        )}
      />
      {registration && registration.redirectTo === ticketPath ? <RegisterCustomerPage
        inline={{
          state: registration,
          onComplete: () => {
            setRegistrationOpen(false);
            setTicketRefreshRevision(revision => revision + 1);
          },
        }}
        renderLoading={() => <CustomerLoading />}
        renderPresentation={(model) => <TicketRegistrationDrawer
          model={model}
          open={registrationOpen}
          onOpenChange={setRegistrationOpen}
          onClosed={() => setRegistration(null)}
          finalFocus={registrationTrigger}
        />}
      /> : null}
    </>
  );
}

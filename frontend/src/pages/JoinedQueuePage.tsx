import {currentJourneyStage,journeyStageLabels,type QueueJourneyProgress} from "../../../shared/queueJourneyProgress";
import { getBookingEmailStatus, needsEmailDeliveryFallback } from "../utils/ticketEmailStatus";
import { customerArrivalPassAvailable } from "../customer/utils/customerTicketStatus";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Alert,
  Badge,
  Button,
  Container,
  Divider,
  Group,
  Modal,
  Paper,
  ScrollArea,
  SimpleGrid,
  Stack,
  Text,
  Textarea,
  Title
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { IconArrowLeft, IconBuildingStore, IconCalendar, IconCheck, IconClock, IconInfoCircle, IconMessageDots, IconStar, IconTicket, IconX } from "@tabler/icons-react";
import "jsbarcode/dist/barcodes/JsBarcode.code128.min.js";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { CancelQueueTicketRequest, CustomerVisitReviewStatus, PublicVendorProfileResponse, QueueJoinPaymentSyncResponse, QueueSnapshot, StoreHourSummary } from "@shared";
import { ApiError, apiRequest, runtimeApiBaseUrl } from "../api/client";
import { ArrivalBarcodeController, type ArrivalBarcode, type ArrivalBarcodeState } from "../utils/arrivalBarcode";
import ArrivalQRCode from "../components/ArrivalQRCode";
import ResourceErrorState from "../components/ResourceErrorState";
import { useAuth } from "../context/AuthContext";
import { buildJoinPath, buildJoinedQueuePathWithTicket } from "../queuePaths";
import ContactForm from "../components/ContactForm";
import FiveStarRatingInput from "../components/FiveStarRatingInput";
import { clearJoinedQueueAccess, getJoinedQueueAccess } from "../utils/joinedQueueAccess";
import { buildVendorThemeStyle, resolveVendorProfileMedia } from "../utils/vendorTheme";
import { getErrorMessage } from "../utils/errors";
import {
  getCustomerTicketStateSummary,
  getQueueStateSummary,
  isQueueAcceptingJoins
} from "../utils/queueStatus";
import { getQueueCustomerFullNameLabel } from "../utils/queueNames";

export function QueueJourneyProgressView({journey}:{journey:QueueJourneyProgress}) {
 const current=currentJourneyStage(journey);
 return <section aria-label="Your service journey"><h3>Your service journey</h3><p>Keep reference {journey.reference} throughout your visit.</p>{current?<p role="status"><strong>{current.label}</strong>: {journeyStageLabels[current.state]}{current.queuePosition?` · Position ${current.queuePosition} at this station`:''}</p>:null}<ol>{journey.stages.map(stage=><li key={stage.ordinal} aria-current={stage.ordinal===journey.currentStage?'step':undefined}><strong>{stage.label}</strong> · {journeyStageLabels[stage.state]} · Reference {stage.reference}</li>)}</ol><p>Ask staff if you need to change or cancel the remaining steps.</p></section>;
}

function hexToRgba(hex: string, alpha: number): string {
  const normalized = /^#[0-9a-f]{6}$/i.test(hex) ? hex : "#ffffff";
  const value = normalized.replace("#", "");
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);

  return `rgba(${red}, ${green}, ${blue}, ${Math.min(1, Math.max(0, alpha))})`;
}

const weekdayLabels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function canonicalLocationSlug(slug: string): string {
  return slug.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
}

export function isOwnTicketSnapshot(
  value: unknown,
  tenantSlug: string,
  locationSlug: string | undefined,
  lookupCode: string
): value is QueueSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<QueueSnapshot>;
  return candidate.tenant?.slug === tenantSlug.toLowerCase()
    && (!locationSlug || candidate.location?.slug === canonicalLocationSlug(locationSlug))
    && candidate.focusTicket?.lookupCode?.toUpperCase() === lookupCode.toUpperCase()
    && Boolean(candidate.stats && candidate.queueDay && candidate.queueIntake);
}

export function parseTicketStreamSnapshot(
  data: string,
  tenantSlug: string,
  locationSlug: string | undefined,
  lookupCode: string
): QueueSnapshot | null {
  try {
    const value: unknown = JSON.parse(data);
    return isOwnTicketSnapshot(value, tenantSlug, locationSlug, lookupCode) ? value : null;
  } catch {
    return null;
  }
}

export function ticketRetryDelay(retryCount: number, retryAfterAt: number, now = Date.now()): number {
  const backoff = Math.min(60000, 2000 * 2 ** Math.min(retryCount, 5));
  return Math.max(backoff, retryAfterAt - now, 0);
}

function getTodayIndex(timezone?: string): number {
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone || "Asia/Manila",
    weekday: "short"
  }).format(new Date());

  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekday);
}

function formatDisplayTime(value: string): string {
  const [hourValue = "0", minuteValue = "0"] = value.split(":");
  const hour = Number(hourValue);
  const period = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 || 12;

  return `${displayHour}:${minuteValue.padStart(2, "0")} ${period}`;
}

function formatJoinedDate(value?: string | Date | null, timezone?: string): string {
  if (!value) {
    return "--";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "--";
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: timezone || "Asia/Manila"
  }).formatToParts(date);
  const valueFor = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || "";

  return `${valueFor("day")} ${valueFor("month")} ${valueFor("year")} at ${valueFor("hour")}:${valueFor("minute")} ${valueFor("dayPeriod").toUpperCase()}`;
}

function formatHoursLabel(hours: StoreHourSummary[]): string {
  const openHours = hours.filter((hour) => !hour.isClosed);
  if (!openHours.length) {
    return "Closed";
  }

  return openHours
    .map((hour) => {
      if (!hour.opensAt || !hour.closesAt) return "--  •  --";
      if (hour.opensAt === "00:00" && hour.closesAt === "00:00") return "Open 24h";
      return `${formatDisplayTime(hour.opensAt)}  •  ${formatDisplayTime(hour.closesAt)}`;
    })
    .join(", ");
}

function normalizeHours(hours: StoreHourSummary[] = []): StoreHourSummary[][] {
  return Array.from({ length: 7 }, (_, weekday) => {
    const matching = hours.filter((item) => item.weekday === weekday);
    return matching.length
      ? matching
      : [{ weekday, opensAt: "", closesAt: "", isClosed: true }];
  });
}

function TicketBarcode({ value }: { value: string }) {
  const barcodeRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    if (!barcodeRef.current || !value) {
      return;
    }

    window.JsBarcode(barcodeRef.current, value, {
      background: "#ffffff",
      displayValue: false,
      format: "CODE128",
      height: 56,
      lineColor: "#17202a",
      margin: 0,
      marginLeft: 20,
      marginRight: 20,
      marginTop: 4,
      marginBottom: 4,
      width: 2
    });
  }, [value]);

  return (
    <div className="ticket-page-barcode" aria-label={`Ticket ID ${value}`}>
      <svg
        ref={barcodeRef}
        aria-label={`Ticket code for ticket ID ${value}`}
        preserveAspectRatio="none"
        role="img"
      />
      <Text className="ticket-page-barcode-value" c="dimmed" size="sm">
        {value}
      </Text>
    </div>
  );
}

export type ArrivalCodePresentationModel = ArrivalBarcodeState & { graphic: ReactNode; onRetry: () => void };
function RotatingTicketBarcode({ ticketId, token, renderPresentation }: Readonly<{ ticketId: string; token: string; renderPresentation?: (model: ArrivalCodePresentationModel) => ReactNode }>) {
  const [state, setState] = useState<ArrivalBarcodeState>({ value: "", remainingSeconds: 0, loading: true, error: "" });
  const controller = useRef<ArrivalBarcodeController | null>(null);
  useEffect(() => {
    const current = new ArrivalBarcodeController({
      fetchBarcode: () => apiRequest<ArrivalBarcode>(`/account/queue/tickets/${encodeURIComponent(ticketId)}/barcode`, { method: "POST", token, body: {} }),
      onChange: setState
    });
    controller.current = current;
    const refreshVisible = () => {
      if (document.hidden) current.pause();
      else current.setOffline(!navigator.onLine);
    };
    refreshVisible();
    document.addEventListener("visibilitychange", refreshVisible);
    window.addEventListener("online", refreshVisible);
    window.addEventListener("offline", refreshVisible);
    return () => {
      current.dispose();
      controller.current = null;
      document.removeEventListener("visibilitychange", refreshVisible);
      window.removeEventListener("online", refreshVisible);
      window.removeEventListener("offline", refreshVisible);
    };
  }, [ticketId, token]);
  // eslint-disable-next-line react-hooks/refs -- The presenter receives a ref or event callback without reading it during render.
  if (renderPresentation) return renderPresentation({ ...state, graphic: state.value ? <ArrivalQRCode value={state.value} /> : null, onRetry: () => void controller.current?.refresh() });
  return <Stack gap="xs" aria-live="polite">
    {state.value ? <><ArrivalQRCode value={state.value} /><Text className="ticket-page-barcode-value" ta="center" c="dimmed" size="sm">{state.value}</Text><Text ta="center" c="dimmed" size="sm" aria-live="off">Refreshes in {state.remainingSeconds}s</Text></> :
      <Text ta="center" c="dimmed" size="sm">{state.loading ? "Loading arrival QR code…" : state.error}</Text>}
    {state.error ? <Button mih={44} onClick={() => void controller.current?.refresh()} variant="default">Retry QR code</Button> : null}
  </Stack>;
}

// CUSTOMER TICKET PRESENTATION CONTRACT START
export interface JoinedQueuePresentationModel {
 snapshot:QueueSnapshot|null;error:string;businessName:string;locationName:string;backLink:string;vendorDetailsPath:string;joinPath:string;bookingPath:string;bookingAvailable:boolean;canJoinAgain:boolean;canCancelTicket:boolean;ticketState:ReturnType<typeof getCustomerTicketStateSummary>;queueState:ReturnType<typeof getQueueStateSummary>;ticketDisplayStatus:string;ticketBarcode:ReactNode;emailDeliveryFallback:boolean;isBookingTicket:boolean;linkedBookingReference?:string|null;bookingEmailStatus:string;customerAuthenticated:boolean;registrationState:unknown;
 cancelSubmitting:boolean;cancelConfirmOpen:boolean;setCancelConfirmOpen:(v:boolean)=>void;cancelErrorModalOpen:boolean;setCancelErrorModalOpen:(v:boolean)=>void;handleCancelTicket:()=>Promise<void>;
 queueRatingOpen:boolean;setQueueRatingOpen:(v:boolean)=>void;queueRatingStars:number;setQueueRatingStars:(v:number)=>void;queueRatingComment:string;setQueueRatingComment:(v:string)=>void;queueRatingSubmitting:boolean;queueRatingStatus:CustomerVisitReviewStatus|null;handleSubmitQueueRating:()=>Promise<void>;
}
// CUSTOMER TICKET PRESENTATION CONTRACT END
function advanceRatingScope(current: { identity: string; generation: number }, identity: string) {
  if (current.identity !== identity) {
    current.identity = identity;
    current.generation += 1;
  }
  return JSON.stringify([identity, current.generation]);
}

export default function JoinedQueuePage({renderPresentation,renderUnavailable,renderPendingPayment,renderArrivalCode,renderArrivalStatus}:{renderArrivalCode?:(model:ArrivalCodePresentationModel)=>ReactNode;renderArrivalStatus?:(message:string)=>ReactNode;renderPresentation?:(model:JoinedQueuePresentationModel)=>ReactNode;renderUnavailable?:(error:string,back:string)=>ReactNode;renderPendingPayment?:(model:{error:string;pending:boolean;busy:boolean;back:string})=>ReactNode;}={}) {
  const { tenantSlug, locationSlug } = useParams<{ tenantSlug: string; locationSlug?: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { token, user } = useAuth();
  const [snapshot, setSnapshot] = useState<(QueueSnapshot & { emailQuotaPolicy?: "unmetered" }) | null>(null);
  const [bookingAvailable, setBookingAvailable] = useState(false);
  const [error, setError] = useState("");
  const [responseStatus, setResponseStatus] = useState<number | null>(null);
  const [paymentSyncing, setPaymentSyncing] = useState(false);
  const [paymentSyncPending, setPaymentSyncPending] = useState(false);
  const [cancelSubmitting, setCancelSubmitting] = useState(false);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [cancelErrorModalOpen, setCancelErrorModalOpen] = useState(false);
  const [hoursOpened, setHoursOpened] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [queueRatingOpenScope, setQueueRatingOpenScope] = useState<string | null>(null);
  const [queueRatingStarsEntry, setQueueRatingStarsEntry] = useState<{ scope: string; value: number } | null>(null);
  const [queueRatingCommentEntry, setQueueRatingCommentEntry] = useState<{ scope: string; value: string } | null>(null);
  const [queueRatingSubmittingEntry, setQueueRatingSubmittingEntry] = useState<{ scope: string; value: boolean } | null>(null);
  const [queueRatingEntry, setQueueRatingEntry] = useState<{ scope: string; status: CustomerVisitReviewStatus } | null>(null);
  const isMobile = useMediaQuery("(max-width: 48em)");
  const lookupCode = searchParams.get("ticket") || "";
  const ratingTicketId = String(snapshot?.focusTicket?.id || "");
  const ratingIdentity = JSON.stringify([token, user?.id, lookupCode, ratingTicketId]);
  const ratingScopeGeneration = useRef({ identity: ratingIdentity, generation: 0 });
  const ratingScope = advanceRatingScope(ratingScopeGeneration.current, ratingIdentity);
  const ratingScopeRef = useRef(ratingScope);
  ratingScopeRef.current = ratingScope;
  const ratingPageActive = useRef(true);
  useEffect(() => {
    ratingPageActive.current = true;
    return () => { ratingPageActive.current = false; };
  }, []);
  const isCurrentRatingScope = (scope: string) => ratingPageActive.current && ratingScopeRef.current === scope;
  const queueRatingOpen = queueRatingOpenScope === ratingScope;
  const setQueueRatingOpen = (open: boolean) => setQueueRatingOpenScope(open ? ratingScope : null);
  const queueRatingStars = queueRatingStarsEntry?.scope === ratingScope ? queueRatingStarsEntry.value : 0;
  const setQueueRatingStars = (value: number) => setQueueRatingStarsEntry({ scope: ratingScope, value });
  const queueRatingComment = queueRatingCommentEntry?.scope === ratingScope ? queueRatingCommentEntry.value : "";
  const setQueueRatingComment = (value: string) => setQueueRatingCommentEntry({ scope: ratingScope, value });
  const queueRatingSubmitting = queueRatingSubmittingEntry?.scope === ratingScope && queueRatingSubmittingEntry.value === true;
  const setQueueRatingSubmitting = (value: boolean) => setQueueRatingSubmittingEntry({ scope: ratingScope, value });
  const queueRatingStatus = queueRatingEntry?.scope === ratingScope ? queueRatingEntry.status : null;
  const ratingVisitComplete = snapshot?.focusTicket?.status === "served" || snapshot?.focusTicket?.serviceOutcome === "completed";
  const paymentId = searchParams.get("payment");
  const paymentStatus = searchParams.get("payment_status");
  const tenantSlugValue = tenantSlug || "";

  const prefill = (location.state as { registrationPrefill?: { name?: string; email?: string; phone?: string } } | null)
    ?.registrationPrefill;
  const registrationState = useMemo(
    () => ({
      prefill,
      redirectTo: `${location.pathname}${location.search}${location.hash}`,
      claimLookupCode: lookupCode
    }),
    [location.hash, location.pathname, location.search, lookupCode, prefill]
  );
  const missingTenant = !tenantSlugValue;
  const shouldAwaitPaymentSync = Boolean(paymentId) && paymentStatus !== "cancelled" && !lookupCode;
  const missingLookupCode = !lookupCode && !shouldAwaitPaymentSync;

  const joinPath = buildJoinPath(tenantSlugValue, locationSlug);
  const vendorDetailsPath = `/vendors/${tenantSlugValue}`;
  const backLink = user ? "/account/tickets" : "/vendors";
  const backLabel = user ? "Back to queue list" : "Back to vendors";
  const locationHours = normalizeHours(snapshot?.location?.hours || []);
  const todayIndex = getTodayIndex(snapshot?.location?.timezone);
  const theme = resolveVendorProfileMedia(
    snapshot?.publicBoardTheme.theme,
    snapshot?.businessProfileTheme?.theme
  );
  const cardStyle: CSSProperties = theme
    ? {
        backgroundColor: hexToRgba(theme.cardBackgroundColor, theme.cardAlpha),
        border: `${theme.cardBorderSize}px solid ${theme.cardBorderColor}`,
        borderRadius: theme.cardBorderRadius,
        color: theme.bodyColor
      }
    : {
        backgroundColor: "rgba(255, 250, 244, 0.9)",
        border: "1px solid rgba(234, 220, 207, 0.9)",
        borderRadius: 28
      };
  const themeStyle = buildVendorThemeStyle(theme);
  const buttonStyle: CSSProperties | undefined = theme
    ? {
        background: theme.buttonBackgroundColor,
        borderColor: theme.buttonBorderColor,
        color: theme.buttonTextColor
      }
    : undefined;
  const headerColor = theme?.headerColor || "#24160f";
  const subheaderColor = theme?.subheaderColor || "#8a5c39";
  const bodyColor = theme?.bodyColor || "#3f3027";
  const businessName = snapshot?.tenant?.name || tenantSlugValue;
  const locationName = snapshot?.location?.name || "Main location";
  const locationDetailLabel = [snapshot?.location?.city, snapshot?.location?.province].filter(Boolean).join(", ") || snapshot?.location?.country || "Philippines";
  const linkedBookingReference = snapshot?.focusTicket?.linkedBookingReference;
  const isBookingTicket = Boolean(linkedBookingReference) || snapshot?.focusTicket?.servicePriorityBand === "checked_in_booking";
  const emailDeliveryFallback = needsEmailDeliveryFallback(snapshot?.focusTicket, snapshot?.emailQuotaPolicy);
  const bookingEmailStatus = getBookingEmailStatus(snapshot?.focusTicket, snapshot?.emailQuotaPolicy);
  const ticketIsConfirmed = Boolean(
    snapshot?.focusTicket?.status === "called" && snapshot.focusTicket.customerConfirmedAt
  );
  const legacyTicketState = getCustomerTicketStateSummary(
    snapshot?.focusTicket?.status,
    snapshot?.focusTicket?.customerConfirmedAt
  );
  const ownJourney=snapshot?.focusTicket?.journey;
  const ownJourneyStage=ownJourney?currentJourneyStage(ownJourney):null;
  const ticketState=ownJourneyStage?{...legacyTicketState,label:journeyStageLabels[ownJourneyStage.state]}:legacyTicketState;
  const ticketDisplayStatus = ticketIsConfirmed
    ? "confirmed"
    : snapshot?.focusTicket?.status || "waiting";
  const themedMediaStyle: CSSProperties | undefined = theme
    ? {
        backgroundColor: hexToRgba(theme.cardBackgroundColor, Math.min(1, theme.cardAlpha + 0.08)),
        backgroundImage: theme.backgroundImageUrl
          ? `linear-gradient(rgba(255,255,255,0.08), rgba(255,255,255,0.08)), url(${theme.backgroundImageUrl})`
          : undefined,
        backgroundSize: theme.backgroundImageFit || "cover",
        backgroundPosition: "center",
        backgroundRepeat: "no-repeat"
      }
    : undefined;
  const bookingPath = `/vendors/${tenantSlugValue}/book${locationSlug ? `?location=${encodeURIComponent(locationSlug)}` : ""}`;
  const vendorIsInactive = snapshot ? !snapshot.tenant.isActive : false;
  const locationIsClosed = snapshot?.location ? !snapshot.location.openStatus.isOpen : false;
  const queueState = getQueueStateSummary(snapshot);
  const ticketIsWaiting = ownJourneyStage?ownJourneyStage.state==="waiting":snapshot?.focusTicket?.status === "waiting";
  const ticketIsCarriedOver = Boolean(
    snapshot?.focusTicket?.isCarriedOver ||
    snapshot?.focusTicket?.servicePriorityBand === "carry_over" ||
    Number(snapshot?.focusTicket?.carryOverCount || 0) > 0
  );
  const canJoinAgain =
    !ownJourney && isQueueAcceptingJoins(snapshot) &&
    !ticketIsWaiting &&
    !vendorIsInactive &&
    !locationIsClosed;
  const userIsCustomer = Boolean(user?.roles?.includes("customer"));
  const storedAccess = getJoinedQueueAccess(lookupCode);
  const cancellationContact = {
    customerEmail: user?.email || storedAccess?.customerEmail || prefill?.email || "",
    customerPhone: user?.phone || storedAccess?.customerPhone || prefill?.phone || ""
  };
  const canCancelTicket = !ownJourney&&snapshot?.focusTicket?.status === "waiting";
  const ownershipVerificationError = "We could not verify that this ticket belongs to you.";

  useEffect(() => {
    if (!tenantSlugValue) {
      setBookingAvailable(false);
      return undefined;
    }

    let active = true;
    setBookingAvailable(false);

    void apiRequest<PublicVendorProfileResponse>(`/public/vendors/${tenantSlugValue}`)
      .then((data) => {
        if (active) {
          setBookingAvailable(Boolean(data.vendor.capabilities.booking));
        }
      })
      .catch(() => {
        if (active) {
          setBookingAvailable(false);
        }
      });

    return () => {
      active = false;
    };
  }, [tenantSlugValue]);

  useEffect(() => {
    if (!token || !userIsCustomer || !lookupCode || !ratingVisitComplete) {
      setQueueRatingEntry(null);
      return undefined;
    }

    let active = true;
    void apiRequest<CustomerVisitReviewStatus>(`/account/tickets/${encodeURIComponent(lookupCode)}/rating`, { token })
      .then((data) => {
        if (active) {
          setQueueRatingEntry({ scope: ratingScope, status: data });
        }
      })
      .catch((error) => {
        if (active && !(error instanceof ApiError && error.status === 429)) {
          setQueueRatingEntry({ scope: ratingScope, status: { eligible: false, rating: null } });
        }
      });

    return () => {
      active = false;
    };
  }, [lookupCode, ratingScope, ratingVisitComplete, token, userIsCustomer]);

  useEffect(() => {
    if (missingTenant || missingLookupCode) {
      return undefined;
    }

    const basePath = locationSlug
      ? `/public/tenant/${encodeURIComponent(tenantSlugValue)}/location/${encodeURIComponent(locationSlug)}`
      : `/public/tenant/${encodeURIComponent(tenantSlugValue)}`;
    const query = `?lookupCode=${encodeURIComponent(lookupCode)}`;
    let active = true;
    let requestId = 0;
    let retryCount = 0;
    let retryAfterAt = 0;
    let readTimer: number | null = null;
    let watchdog: number | null = null;
    let readController: AbortController | null = null;
    let eventSource: EventSource | null = null;

    const clearReadTimer = () => {
      if (readTimer !== null) window.clearTimeout(readTimer);
      readTimer = null;
    };

    const closeStream = () => {
      if (watchdog !== null) window.clearTimeout(watchdog);
      watchdog = null;
      eventSource?.close();
      eventSource = null;
    };

    const scheduleRead = (delay: number) => {
      clearReadTimer();
      if (!active || document.hidden) return;
      readTimer = window.setTimeout(() => {
        readTimer = null;
        void loadSnapshot();
      }, Math.max(delay, retryAfterAt - Date.now(), 0));
    };

    const recoverStream = () => {
      if (!active || !eventSource) return;
      closeStream(); // EventSource's implicit retry does not expose 429 or Retry-After.
      setError("Live updates interrupted. Reconnecting…");
      scheduleRead(ticketRetryDelay(retryCount, retryAfterAt));
      retryCount += 1;
    };

    const resetWatchdog = () => {
      if (watchdog !== null) window.clearTimeout(watchdog);
      watchdog = window.setTimeout(recoverStream, 50000);
    };

    const startStream = () => {
      if (!active || document.hidden || eventSource) return;
      const stream = new EventSource(`${runtimeApiBaseUrl()}${basePath}/stream${query}`, {
        withCredentials: true
      });
      eventSource = stream;
      stream.onopen = () => {
        if (active && eventSource === stream) resetWatchdog();
      };
      stream.onmessage = (event) => {
        if (!active || eventSource !== stream) return;
        try {
          const data = parseTicketStreamSnapshot(event.data, tenantSlugValue, locationSlug, lookupCode);
          if (!data) throw new Error("Ticket stream scope mismatch.");
          setSnapshot(data);
          setError("");
          setResponseStatus(null);
          retryCount = 0;
          retryAfterAt = 0;
          resetWatchdog();
        } catch {
          recoverStream();
        }
      };
      stream.addEventListener("heartbeat", () => {
        if (active && eventSource === stream) resetWatchdog();
      });
      stream.onerror = recoverStream;
    };

    setSnapshot(null);

    const handleLoadError = (loadError: unknown) => {
      const status = loadError instanceof ApiError ? loadError.status : null;
      if (status === 401 || status === 403 || status === 404) {
        closeStream();
        setSnapshot(null);
        setError(getErrorMessage(loadError));
        setResponseStatus(status);
        return;
      }

      setError(getErrorMessage(loadError));
      setResponseStatus(status);
      if (status === 429 && loadError instanceof ApiError) {
        retryAfterAt = Math.max(retryAfterAt, loadError.retryAt || 0);
      }
      scheduleRead(ticketRetryDelay(retryCount, retryAfterAt));
      retryCount += 1;
    };

    const loadSnapshot = async () => {
      if (!active || document.hidden) return;
      const currentRequest = ++requestId;
      const controller = new AbortController();
      readController = controller;
      try {
        const data = await apiRequest<QueueSnapshot>(`${basePath}/queue${query}`, {
          token,
          signal: controller.signal
        });
        if (active && currentRequest === requestId && !controller.signal.aborted) {
          if (!isOwnTicketSnapshot(data, tenantSlugValue, locationSlug, lookupCode)) {
            throw new Error("Ticket response could not be verified.");
          }
          setSnapshot(data);
          setError("");
          setResponseStatus(null);
          startStream();
        }
      } catch (loadError) {
        if (active && currentRequest === requestId && !controller.signal.aborted) {
          handleLoadError(loadError);
        }
      } finally {
        if (readController === controller) readController = null;
      }
    };

    const refreshOnVisibility = () => {
      if (document.hidden) {
        clearReadTimer();
        closeStream();
        readController?.abort();
      } else {
        scheduleRead(0);
      }
    };
    document.addEventListener("visibilitychange", refreshOnVisibility);
    scheduleRead(0);

    return () => {
      active = false;
      requestId += 1;
      clearReadTimer();
      document.removeEventListener("visibilitychange", refreshOnVisibility);
      closeStream();
      readController?.abort();
    };
  }, [
    locationSlug,
    lookupCode,
    missingLookupCode,
    missingTenant,
    tenantSlugValue,
    token
  ]);

  useEffect(() => {
    if (!tenantSlugValue || !paymentId || paymentStatus === "cancelled" || lookupCode) {
      return;
    }

    let active = true;
    setPaymentSyncing(true);
    setPaymentSyncPending(false);
    setError("");

    notifications.show({
      color: "blue",
      icon: <IconInfoCircle size={18} />,
      message: "Confirming your queue fee payment...",
      title: "Payment received"
    });

    const basePath = locationSlug
      ? `/public/tenant/${tenantSlugValue}/location/${locationSlug}`
      : `/public/tenant/${tenantSlugValue}`;

    apiRequest<QueueJoinPaymentSyncResponse>(`${basePath}/join-payments/${paymentId}/sync`, {
      method: "POST"
    })
      .then((data) => {
        if (!active) {
          return;
        }

        if (data.paid && data.ticket?.lookupCode) {
          notifications.show({
            color: "teal",
            icon: <IconCheck size={18} />,
            message: "Your ticket has been issued.",
            title: "Joined queue"
          });
          navigate(buildJoinedQueuePathWithTicket(tenantSlugValue, data.ticket.lookupCode, data.payment.locationSlug ?? locationSlug), {
            replace: true
          });
          return;
        }

        setPaymentSyncPending(true);
        notifications.show({
          color: "blue",
          icon: <IconInfoCircle size={18} />,
          message: "Payment is still being confirmed. Please refresh in a moment.",
          title: "Payment pending"
        });
      })
      .catch((syncError) => {
        if (active) {
          setError(getErrorMessage(syncError));
          setResponseStatus(syncError instanceof ApiError ? syncError.status : null);
          setPaymentSyncPending(false);
        }
      })
      .finally(() => {
        if (active) {
          setPaymentSyncing(false);
        }
      });

    return () => {
      active = false;
    };
  }, [locationSlug, lookupCode, navigate, paymentId, paymentStatus, tenantSlugValue]);

  if (missingTenant) {
    return <Navigate replace to="/" />;
  }

  if (missingLookupCode) {
    return <Navigate replace to={buildJoinPath(tenantSlugValue, locationSlug)} />;
  }

  if ([401, 403, 404].includes(responseStatus || 0)) {
    if(renderUnavailable)return renderUnavailable(error,backLink);
    return (
      <ResourceErrorState
        backLabel={backLabel}
        backTo={backLink}
        error={error}
        onRetry={() => window.location.reload()}
        resourceName="queue ticket"
        status={responseStatus}
      />
    );
  }

  if (shouldAwaitPaymentSync && !lookupCode) {
    if(renderPendingPayment)return renderPendingPayment({error,pending:paymentSyncPending,busy:paymentSyncing,back:backLink});
    return (
      <Stack className="vendor-profile-page" gap="xl" style={themeStyle}>
        <Container size="sm" w="100%">
          <Button
            className="ticket-page-back-button"
            component={Link}
            leftSection={<IconArrowLeft size={18} />}
            mb="md"
            to={backLink}
            variant="subtle"
            w="fit-content"
          >
            {backLabel}
          </Button>
          <Paper className="booking-detail-services-card" p={{ base: "lg", md: "xl" }}>
            <Stack gap="md">
              {error ? (
                <Alert color="red" title="Payment confirmation failed">
                  {error}
                </Alert>
              ) : paymentSyncPending ? (
                <Alert color="yellow" title="Payment confirmation is still pending">
                  We have not received the final payment confirmation yet. Refresh this page in a moment to load your ticket.
                </Alert>
              ) : (
                <Alert color="blue" title="Confirming payment">
                  We are confirming your queue fee payment and will load your ticket as soon as it is issued.
                </Alert>
              )}
              <Group>
                <Button loading={paymentSyncing} onClick={() => window.location.reload()}>
                  Refresh payment status
                </Button>
                <Button component={Link} to={backLink} variant="subtle">
                  {backLabel}
                </Button>
              </Group>
            </Stack>
          </Paper>
        </Container>
      </Stack>
    );
  }

  async function handleCancelTicket() {
    setCancelSubmitting(true);
    setError("");

    try {
      await apiRequest<{ ticket: { lookupCode: string; status: string } }, CancelQueueTicketRequest>(
        `${locationSlug ? `/public/tenant/${tenantSlugValue}/location/${locationSlug}` : `/public/tenant/${tenantSlugValue}`}/tickets/${lookupCode}`,
        {
          method: "DELETE",
          body: cancellationContact,
          token
        }
      );

      clearJoinedQueueAccess(lookupCode);
      setSnapshot((current) =>
        current
          ? {
              ...current,
              focusTicket: current.focusTicket
                ? {
                    ...current.focusTicket,
                    status: "cancelled",
                    position: null
                  }
                : null
            }
          : current
      );
      setCancelConfirmOpen(false);
    } catch (cancelError) {
      const message = getErrorMessage(cancelError);
      if (message === ownershipVerificationError) {
        setCancelConfirmOpen(false);
        setCancelErrorModalOpen(true);
        return;
      }
      setError(message);
    } finally {
      setCancelSubmitting(false);
    }
  }

  async function reconcileQueueRatingAfterConflict(scope: string) {
    try {
      const current = await apiRequest<CustomerVisitReviewStatus>(`/account/tickets/${encodeURIComponent(lookupCode)}/rating`, { token });
      if (isCurrentRatingScope(scope)) setQueueRatingEntry({ scope, status: current });
    } catch { /* Preserve the existing form and error. */ }
  }

  async function handleSubmitQueueRating() {
    if (!token || !queueRatingStars || queueRatingSubmitting) {
      return;
    }

    setQueueRatingSubmitting(true);
    try {
      const data = await apiRequest<{
        rating: NonNullable<CustomerVisitReviewStatus["rating"]>;
      }, { stars: number; comment: string }>(
        `/account/tickets/${encodeURIComponent(lookupCode)}/rating`,
        {
          method: "POST",
          token,
          body: { stars: queueRatingStars, comment: queueRatingComment }
        }
      );
      if (!isCurrentRatingScope(ratingScope)) return;
      setQueueRatingEntry({ scope: ratingScope, status: { eligible: true, rating: data.rating } });
      setQueueRatingOpen(false);
      notifications.show({
        color: "teal",
        title: "Rating submitted",
        message: "Thank you for rating this vendor."
      });
    } catch (ratingError) {
      if (!isCurrentRatingScope(ratingScope)) return;
      notifications.show({
        color: "red",
        title: "Could not submit rating",
        message: getErrorMessage(ratingError)
      });
      if (ratingError instanceof ApiError && ratingError.status === 409) {
        await reconcileQueueRatingAfterConflict(ratingScope);
      }
    } finally {
      if (isCurrentRatingScope(ratingScope)) setQueueRatingSubmitting(false);
    }
  }

  const focusTicket = snapshot?.focusTicket;
  let ticketBarcode = renderArrivalStatus ? renderArrivalStatus(error || "Loading ticket arrival details…") : <Text ta="center" c="dimmed" size="sm">{error || "Loading ticket arrival details…"}</Text>;
  if (focusTicket && !customerArrivalPassAvailable(focusTicket)) {
    ticketBarcode = renderArrivalStatus ? renderArrivalStatus("Your arrival pass is no longer needed.") : <Text ta="center" c="dimmed" size="sm">Your arrival pass is no longer needed.</Text>;
  }
  if (focusTicket && customerArrivalPassAvailable(focusTicket) && !focusTicket.barcodeRotationRequired) ticketBarcode = <TicketBarcode value={focusTicket.lookupCode} />;
  if (focusTicket?.barcodeRotationRequired && customerArrivalPassAvailable(focusTicket)) {
    ticketBarcode = token ? <RotatingTicketBarcode key={`${focusTicket.id}:${token}`} ticketId={focusTicket.id} token={token} renderPresentation={renderArrivalCode} /> :
      renderArrivalStatus ? renderArrivalStatus("Sign in to the ticket owner’s account to display its current arrival QR code.") : <Text ta="center" size="sm">Sign in to the ticket owner’s account to display its current arrival QR code.</Text>;
  }

  if(renderPresentation)return renderPresentation({snapshot,error,businessName,locationName,backLink,vendorDetailsPath,joinPath,bookingPath,bookingAvailable,canJoinAgain,canCancelTicket,ticketState,queueState,ticketDisplayStatus,ticketBarcode,emailDeliveryFallback,isBookingTicket,linkedBookingReference,bookingEmailStatus,customerAuthenticated:userIsCustomer,registrationState,cancelSubmitting,cancelConfirmOpen,setCancelConfirmOpen,cancelErrorModalOpen,setCancelErrorModalOpen,handleCancelTicket,queueRatingOpen,setQueueRatingOpen,queueRatingStars,setQueueRatingStars,queueRatingComment,setQueueRatingComment,queueRatingSubmitting,queueRatingStatus,handleSubmitQueueRating});

  return (
    <Stack className="vendor-profile-page" gap="xl" style={themeStyle}>
      <Container size="xl" w="100%">
        <Button className="ticket-page-back-button" component={Link} leftSection={<IconArrowLeft size={18} />} mb="md" to={backLink} variant="subtle" w="fit-content">
          {backLabel}
        </Button>

        <Modal
          centered
          className="customer-modal"
          transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
          onClose={() => {
            if (!cancelSubmitting) {
              setCancelConfirmOpen(false);
            }
          }}
          opened={cancelConfirmOpen}
          size="md"
          title="Cancel this ticket?"
        >
          <Stack gap="md">
            <Alert color="red" variant="light">
              Cancelling removes your place in today&apos;s queue. If you still need the service later, you&apos;ll have to join again and may receive a new position.
            </Alert>
            <Text c="dimmed" size="sm">
              This action is optional. Keep the ticket if you still plan to visit the vendor today.
            </Text>
            <Stack className="customer-modal-actions ticket-page-cancel-modal-actions" gap="sm">
              <Button color="red" loading={cancelSubmitting} onClick={handleCancelTicket} size="lg">
                Confirm cancel
              </Button>
            </Stack>
          </Stack>
        </Modal>
        <Modal
        centered
        className="customer-modal"
        transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
          onClose={() => setCancelErrorModalOpen(false)}
          opened={cancelErrorModalOpen}
          size="sm"
          title="Unable to cancel ticket"
        >
          <Alert color="red" variant="light">
            {ownershipVerificationError}
          </Alert>
        </Modal>
        <Modal
        centered
        className="customer-modal"
        transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
          opened={hoursOpened}
          onClose={() => setHoursOpened(false)}
          title="Business hours"
          size="lg"
        >
          <Paper className="vendor-location-card ticket-hours-modal-card" p="md" style={themeStyle}>
            <Stack gap="sm">
              <Group justify="space-between" wrap="nowrap">
                <div>
                  <Text className="ticket-hours-modal-location-title" fw={800}>{locationName}</Text>
                  <Text className="ticket-hours-modal-location-detail" size="sm">
                    {locationDetailLabel}
                  </Text>
                </div>
              </Group>

              <div className="vendor-hours-card">
                <Group gap={6} mb={6}>
                  <IconClock size={15} />
                  <Text className="ticket-hours-modal-label" fw={800} size="xs">
                    Store hours
                  </Text>
                </Group>
                <div className="vendor-hours-list">
                  {locationHours.map((hours, weekday) => {
                    const isToday = weekday === todayIndex;
                    const hoursLabel = formatHoursLabel(hours);
                    const isClosed = hoursLabel === "Closed";

                    return (
                      <div
                        aria-current={isToday ? "date" : undefined}
                        className={[
                          "vendor-hours-row",
                          isClosed ? "vendor-hours-row-muted" : "",
                          isToday ? "vendor-hours-row-today" : ""
                        ].filter(Boolean).join(" ")}
                        key={weekday}
                      >
                        <span className="vendor-hours-day">{weekdayLabels[weekday]}</span>
                        <span className="vendor-hours-time">{hoursLabel}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <Group className="customer-modal-actions" mt="xs">
                <Button className="ticket-hours-modal-primary-action" component={Link} size="sm" to={joinPath} variant="light">
                  Join this queue
                </Button>
                {bookingAvailable ? (
                  <Button className="ticket-page-card-action" component={Link} size="sm" to={bookingPath} variant="subtle">
                    Book here
                  </Button>
                ) : null}
              </Group>
            </Stack>
          </Paper>
        </Modal>
        <Modal
        centered
        className="customer-modal contact-vendor-modal"
        transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
          fullScreen={isMobile}
          onClose={() => setContactOpen(false)}
          opened={contactOpen}
          radius={isMobile ? 0 : "xl"}
          size="lg"
          title={
            <Stack gap={2} className="contact-modal-title">
              <Text className="contact-form-eyebrow contact-modal-eyebrow">CONTACT VENDOR</Text>
              <Text className="contact-form-title">Send {businessName || "the vendor"} a Message</Text>
            </Stack>
          }
          styles={{
            header: {
              alignItems: "flex-start",
              padding: "1.25rem 1.25rem 0.75rem"
            },
            title: {
              flex: 1,
              marginRight: "1rem",
              minWidth: 0
            },
            close: {
              marginTop: "0.1rem"
            }
          }}
        >
          <ContactForm
            scope="vendor"
            recipientName={businessName || "the vendor"}
            intro="Use this form to ask about this vendor's services, booking details, or public profile."
          />
        </Modal>
        <Modal
          centered
          className="customer-modal queue-rating-modal"
          closeOnClickOutside={!queueRatingSubmitting}
          closeOnEscape={!queueRatingSubmitting}
          onClose={() => {
            if (!queueRatingSubmitting) {
              setQueueRatingOpen(false);
            }
          }}
          opened={queueRatingOpen}
          size="md"
          title={
            <Stack className="getprio-modal-title" gap={2}>
              <Text className="getprio-modal-eyebrow">QUEUE EXPERIENCE</Text>
              <Text className="getprio-modal-heading">Rate {businessName}</Text>
            </Stack>
          }
          transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
        >
          <div className="queue-rating-modal-shell">
            <ScrollArea
              className="queue-rating-modal-main"
              scrollbars="y"
              scrollbarSize={8}
              styles={{ root: { flex: 1, minHeight: 0 }, viewport: { height: "100%" } }}
              type="hover"
            >
              <Stack gap="md">
                <Text c="dimmed" size="sm">
                  Share a public rating for your completed queue visit. Your comment will appear on the vendor profile.
                </Text>
                <FiveStarRatingInput
                  label={`Rating for ${businessName}`}
                  onChange={setQueueRatingStars}
                  value={queueRatingStars}
                />
                <Textarea
                  autosize
                  label="Optional public comment"
                  maxLength={500}
                  minRows={3}
                  onChange={(event) => setQueueRatingComment(event.currentTarget.value)}
                  value={queueRatingComment}
                />
              </Stack>
            </ScrollArea>
            <Group className="customer-modal-actions queue-rating-modal-actions" justify="flex-end">
              <Button
                disabled={!queueRatingStars}
                loading={queueRatingSubmitting}
                onClick={() => void handleSubmitQueueRating()}
                size="lg"
              >
                Submit rating
              </Button>
            </Group>
          </div>
        </Modal>
        {(shouldAwaitPaymentSync || paymentSyncing || emailDeliveryFallback || (snapshot && queueState.label !== "Open")) ? (
          <Stack className="ticket-page-notifications" gap="sm">
            {emailDeliveryFallback ? <Alert className="ticket-page-status-alert" color="blue" title="Follow updates here">Email updates are not confirmed for this ticket. Keep this page open or use browser notifications to follow your turn.</Alert> : null}
            {shouldAwaitPaymentSync || paymentSyncing ? (
              <Alert className="ticket-page-status-alert" color="blue" title="Confirming payment">
                We are confirming your queue fee payment and loading your ticket.
              </Alert>
            ) : null}
            {snapshot && queueState.label !== "Open" ? (
              <Alert
                className="ticket-page-status-alert ticket-page-queue-alert"
                color={queueState.color}
                icon={<IconInfoCircle size={18} />}
                title={`Queue: ${queueState.label}`}
              >
                {queueState.message}
              </Alert>
            ) : null}

          </Stack>
        ) : null}
        <Paper className="vendor-hero-shell ticket-page-hero booking-detail-page-hero" p={{ base: "lg", md: "xl" }}>
          <SimpleGrid cols={{ base: 1, lg: 2 }} spacing={{ base: "xl", lg: 48 }}>
            <Stack className="booking-detail-info-panel" gap="lg" justify="flex-start">
              <div>
                <Stack gap={6}>
                  <Title className="vendor-hero-title ticket-page-title" order={1}>
                    Your queue ticket
                  </Title>
                  <Group className="ticket-page-vendor-summary" gap="sm" justify="space-between">
                    <Text className="vendor-hero-subtitle" fw={700} size="lg">
                      {businessName} · {locationName}
                    </Text>
                    <Group className="ticket-page-business-hours" c="dimmed" gap={8}>
                      <IconClock className="booking-detail-meta-icon" size={18} />
                      <Text>{formatHoursLabel(locationHours[todayIndex])}</Text>
                      <Button
                        className="ticket-page-inline-hours-button"
                        leftSection={<IconInfoCircle size={14} />}
                        onClick={() => setHoursOpened(true)}
                        radius="xl"
                        size="xs"
                        variant="subtle"
                      >
                        Business hours
                      </Button>
                    </Group>
                  </Group>
                </Stack>
              </div>

              <Paper className="booking-detail-services-card ticket-page-ticket-details-card" p="md">
                <Stack gap="sm">
                  <Text className="finazze-section-label">Ticket details</Text>
                  <div className="ticket-page-ticket-details-summary">
                    <div className="ticket-page-ticket-details-metadata">
                      <div className="ticket-page-ticket-detail-item">
                        <Text c="dimmed" size="sm">Ticket number</Text>
                        <Text fw={900} size="xl">{snapshot?.focusTicket?.ticketNumber || lookupCode}</Text>
                      </div>
                      <Divider className="ticket-page-ticket-detail-divider" orientation="vertical" />
                      <div className="ticket-page-ticket-detail-item">
                        <Text c="dimmed" size="sm">Joined Date</Text>
                        <Text fw={700} size="sm">
                          {formatJoinedDate(
                            snapshot?.focusTicket?.joinedAt,
                            snapshot?.location?.timezone
                          )}
                        </Text>
                      </div>
                    </div>
                    <Group className="ticket-page-ticket-badges" gap="xs">
                      <Badge className={`booking-detail-ticket-status ticket-page-ticket-status ticket-page-ticket-status--${ticketDisplayStatus}`} size="lg">
                        {ticketState.label}
                      </Badge>
                      {isBookingTicket ? (
                        <Badge color="teal" size="lg" variant="light">Booking</Badge>
                      ) : null}
                      {ticketIsCarriedOver ? (
                        <Badge className="ticket-page-carry-over-badge" color="blue" size="lg" variant="light">
                          Carried over
                        </Badge>
                      ) : null}
                    </Group>
                  </div>
                  {snapshot?.focusTicket?.journey?<QueueJourneyProgressView journey={snapshot.focusTicket.journey}/>:null}
                  {isBookingTicket ? (
                    <Stack gap="xs">
                      {linkedBookingReference ? <Text size="sm">Booking reference: <strong>{linkedBookingReference}</strong></Text> : null}
                      <Text c="dimmed" size="sm">Your arrival has been recorded. This ticket now tracks your place in the queue.</Text>
                      {snapshot?.focusTicket?.bookingScheduledStartAt ? <Text c="dimmed" size="sm">The vendor can call this ticket at or after {formatJoinedDate(snapshot.focusTicket.bookingScheduledStartAt, snapshot.location?.timezone)}.</Text> : null}
                      <Text size="sm"><strong>Email alerts:</strong> {bookingEmailStatus}</Text>
                      <Text c="dimmed" size="sm">
                        Browser alerts require queue alerts to be enabled in your account, browser permission, and an active browser subscription.
                        Check your notification settings if you are unsure. Keep this page open to follow live updates.
                      </Text>
                      {user ? (
                        <Button component={Link} to="/account/notifications" variant="subtle" mih={44} size="md">
                          View notification settings
                        </Button>
                      ) : null}
                    </Stack>
                  ) : null}
                  <Divider className="ticket-page-barcode-divider" />
                  {ticketBarcode}
                </Stack>
              </Paper>

              <Divider />
              <Group className="customer-action-row" gap="md">
                <Button
                  className="vendor-theme-button"
                  component={Link}
                  leftSection={<IconBuildingStore size={18} />}
                  size="lg"
                  to={vendorDetailsPath}
                >
                  Vendor details
                </Button>
                <Button
                  className="vendor-theme-button vendor-theme-button-ghost"
                  leftSection={<IconMessageDots size={18} />}
                  onClick={() => setContactOpen(true)}
                  size="lg"
                  variant="subtle"
                >
                  Contact vendor
                </Button>
              </Group>
            </Stack>

            <Paper className="booking-detail-visual-card ticket-page-ticket-visual" style={themedMediaStyle}>
              {theme?.logoUrl ? (
                <div className="booking-detail-logo-frame">
                  <img alt={`${businessName} logo`} src={theme.logoUrl} />
                </div>
              ) : (
                <div className="booking-detail-logo-frame booking-detail-logo-placeholder">
                  <IconTicket size={56} stroke={1.5} />
                </div>
              )}

              <div className="booking-detail-visual-content">
                <Stack align="center" gap={4}>
                  <Text fw={800} size="lg">
                    {snapshot?.focusTicket?.customerName
                      ? getQueueCustomerFullNameLabel(
                          snapshot.focusTicket.customerName,
                          snapshot.focusTicket.customerDisplayName
                        )
                      : "Your queue ticket"}
                  </Text>
                  <Text size="sm">{businessName} · {locationName}</Text>
                </Stack>
                <SimpleGrid cols={{ base: 1, sm: 3 }} mt="lg" spacing="sm">
                  <div className="booking-detail-visual-tile">
                    <Text size="xs">Ticket number</Text>
                    <Text className="booking-detail-ticket-number" fw={900}>{snapshot?.focusTicket?.ticketNumber || lookupCode}</Text>
                  </div>
                  <div className="booking-detail-visual-tile">
                    <Text size="xs">{snapshot?.focusTicket?.journey?"Station position":"Position"}</Text>
                    <Text fw={800}>{ticketIsWaiting && snapshot?.focusTicket?.position ? `#${snapshot.focusTicket.position}` : "--"}</Text>
                    <Text size="sm">{ticketIsWaiting ? "in the queue" : ticketState.label}</Text>
                  </div>
                  <div className="booking-detail-visual-tile">
                    <Text size="xs">{snapshot?.focusTicket?.journey?"Current step":"Estimated wait"}</Text>
                    <Text fw={800}>{snapshot?.focusTicket?.journey?currentJourneyStage(snapshot.focusTicket.journey)?.label:`${snapshot?.focusTicket?.estimatedWaitMinutes ?? snapshot?.stats?.estimatedWaitMinutes ?? 0} mins`}</Text>
                    <Text size="sm">{ticketState.label}</Text>
                  </div>
                </SimpleGrid>
                <Stack className="booking-detail-visual-action ticket-page-ticket-actions" gap="sm">
                  {canCancelTicket ? (
                    <Button className="ticket-page-ticket-cancel-action" color="red" leftSection={<IconX size={16} />} onClick={() => setCancelConfirmOpen(true)} radius="xl">
                      Cancel ticket
                    </Button>
                  ) : null}
                  {!ticketIsWaiting ? (
                    <Stack gap="sm">
                      {snapshot?.focusTicket?.status === "served" && queueRatingStatus?.eligible ? (
                        queueRatingStatus.rating ? (
                          <Group gap={6} justify="center">
                            <IconStar color="#ffd000" fill="#ffd000" size={18} />
                            <Text fw={700}>Rating submitted</Text>
                          </Group>
                        ) : (
                          <Button
                            className="ticket-page-card-action"
                            leftSection={<IconStar size={16} />}
                            onClick={() => setQueueRatingOpen(true)}
                            radius="xl"
                            variant="light"
                          >
                            Rate vendor
                          </Button>
                        )
                      ) : null}
                      <div className="ticket-page-card-actions">
                      <Button
                        className="ticket-page-card-action"
                        component={Link}
                        disabled={!canJoinAgain}
                        leftSection={<IconTicket size={16} />}
                        radius="xl"
                        to={joinPath}
                        variant="subtle"
                      >
                        Join again
                      </Button>
                      {bookingAvailable ? (
                        <>
                          <Text className="ticket-page-card-action-separator" fw={700} size="sm">
                            or
                          </Text>
                          <Button className="ticket-page-card-action" component={Link} leftSection={<IconCalendar size={16} />} radius="xl" to={bookingPath} variant="subtle">
                            Start booking
                          </Button>
                        </>
                      ) : null}
                      </div>
                    </Stack>
                  ) : null}
                </Stack>
              </div>
            </Paper>
          </SimpleGrid>
        </Paper>

        {!userIsCustomer ? (
          <Paper className="ticket-page-save-section" p="xl" shadow="lg" style={cardStyle}>
            <SimpleGrid cols={{ base: 1, md: 2 }} spacing="xl">
              <Stack gap="xs">
                <Text c={subheaderColor} fw={800} size="xs" tt="uppercase" lts={2}>
                  Save this experience
                </Text>
                <Title c={headerColor} order={3}>
                  Create a customer account for faster joins next time.
                </Title>
                <Text c={bodyColor}>
                  Save your contact details, keep your queue activity in one place, and return to this ticket page after registration.
                </Text>
              </Stack>
              <Group align="center" justify="flex-start">
                <Button
                  component={Link}
                  state={registrationState}
                  to="/register/customer"
                  radius="xl"
                  style={buttonStyle}
                >
                  Create customer account
                </Button>
              </Group>
            </SimpleGrid>
          </Paper>
        ) : null}

        {error ? <Alert color="red">{error}</Alert> : null}

        <Paper className="ticket-page-stats-section" px={0} py="xl">
          <Stack gap="md">
            <Group justify="space-between" align="flex-start">
              <div>
                <Text c={subheaderColor} fw={800} size="xs" tt="uppercase" lts={2}>
                  Queue stats
                </Text>
                <Title className="vendor-section-title ticket-page-section-title" order={2}>Queue overview</Title>
              </div>
            </Group>
            <SimpleGrid cols={{ base: 1, md: 3 }} spacing="md">
              <Paper className="ticket-page-metric" p="md">
                <Text c={subheaderColor} fw={800} size="xs" tt="uppercase" lts={2}>
                  ETA
                </Text>
                <Title className="ticket-page-metric-value" order={2}>
                  {ownJourneyStage?journeyStageLabels[ownJourneyStage.state]:`${snapshot?.focusTicket?.estimatedWaitMinutes ?? snapshot?.stats?.estimatedWaitMinutes ?? 0} mins`}
                </Title>
              </Paper>
              <Paper className="ticket-page-metric" p="md">
                <Text c={subheaderColor} fw={800} size="xs" tt="uppercase" lts={2}>
                  Waiting
                </Text>
                <Title className="ticket-page-metric-value" order={2}>
                  {snapshot?.stats?.waitingCount ?? 0}
                </Title>
              </Paper>
              <Paper className="ticket-page-metric" p="md">
                <Text c={subheaderColor} fw={800} size="xs" tt="uppercase" lts={2}>
                  Completed Today
                </Text>
                <Title className="ticket-page-metric-value" order={2}>
                  {snapshot?.stats?.servedToday ?? 0}
                </Title>
              </Paper>
            </SimpleGrid>
          </Stack>
        </Paper>
      </Container>
    </Stack>
  );
}

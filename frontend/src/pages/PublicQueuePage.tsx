import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Box, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconCheck, IconInfoCircle } from "@tabler/icons-react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { QueueJoinPaymentSyncResponse, QueueListTicket, QueueSnapshot } from "@shared";
import { API_BASE_URL, apiRequest } from "../api/client";
import { buildJoinUrl, buildJoinedQueuePathWithTicket } from "../queuePaths";
import { getErrorMessage } from "../utils/errors";
import { resolveVendorProfileMedia } from "../utils/vendorTheme";
import StyledQRCode from "../components/StyledQRCode";
import "./vendorQueueBoard.css";
import { readPreference } from "../vendor/workspace";
import {
  getLocationStatusSummary,
  getQueueStateSummary,
  getTicketStateSummary,
  isQueueAcceptingJoins
} from "../utils/queueStatus";

function hexToRgba(hex: string, alpha: number): string {
  const normalized = /^#[0-9a-f]{6}$/i.test(hex) ? hex : "#ffffff";
  const value = normalized.replace("#", "");
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);

  return `rgba(${red}, ${green}, ${blue}, ${Math.min(1, Math.max(0, alpha))})`;
}

function formatClock(date: Date, timezone?: string): string {
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: timezone || "Asia/Manila"
  }).format(date);
}

function formatCalendarDate(date: Date, timezone?: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    timeZone: timezone || "Asia/Manila"
  }).formatToParts(date);

  return {
    day: parts.find((part) => part.type === "day")?.value || "",
    month: (parts.find((part) => part.type === "month")?.value || "").toUpperCase()
  };
}

function getInitials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || "G";
}

function getEtaLabel(ticket: QueueListTicket, averageServiceMinutes: number) {
  const minutes = Math.max(0, ticket.position * averageServiceMinutes);

  if (!minutes) {
    return "Soon";
  }

  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
  }

  return `${minutes}m`;
}

function usePaymentSync({
  locationSlug,
  navigate,
  paymentId,
  paymentStatus,
  setError,
  setPaymentSyncing,
  tenantSlug
}: {
  locationSlug?: string;
  navigate: ReturnType<typeof useNavigate>;
  paymentId: string | null;
  paymentStatus: string | null;
  setError: (value: string) => void;
  setPaymentSyncing: (value: boolean) => void;
  tenantSlug: string;
}) {
  useEffect(() => {
    if (!tenantSlug || !paymentId) return;
    if (paymentStatus === "cancelled") {
      notifications.show({ color: "blue", icon: <IconInfoCircle size={18} />, message: "No ticket was issued.", title: "Checkout cancelled" });
      return;
    }
    let active = true;
    setPaymentSyncing(true);
    setError("");
    notifications.show({ color: "blue", icon: <IconInfoCircle size={18} />, message: "Confirming your queue fee payment...", title: "Payment received" });
    const basePath = locationSlug ? `/public/tenant/${tenantSlug}/location/${locationSlug}` : `/public/tenant/${tenantSlug}`;
    apiRequest<QueueJoinPaymentSyncResponse>(`${basePath}/join-payments/${paymentId}/sync`, { method: "POST" })
      .then((data) => {
        if (!active) return;
        if (data.paid && data.ticket?.lookupCode) {
          notifications.show({ color: "teal", icon: <IconCheck size={18} />, message: "Your ticket has been issued.", title: "Joined queue" });
          navigate(buildJoinedQueuePathWithTicket(tenantSlug, data.ticket.lookupCode, locationSlug), { replace: true });
          return;
        }
        notifications.show({ color: "blue", icon: <IconInfoCircle size={18} />, message: "Payment is still being confirmed. Please refresh in a moment.", title: "Payment pending" });
      })
      .catch((syncError) => { if (active) setError(getErrorMessage(syncError)); })
      .finally(() => { if (active) setPaymentSyncing(false); });
    return () => { active = false; };
  }, [locationSlug, navigate, paymentId, paymentStatus, setError, setPaymentSyncing, tenantSlug]);
}

function useQueueSnapshot({
  locationSlug,
  lookupCode,
  setError,
  setSnapshot,
  tenantSlug
}: {
  locationSlug?: string;
  lookupCode: string;
  setError: (value: string) => void;
  setSnapshot: (value: QueueSnapshot) => void;
  tenantSlug?: string;
}) {
  const hasSnapshotRef = useRef(false);
  useEffect(() => {
    if (!tenantSlug) return undefined;
    let active = true;
    const query = lookupCode ? `?lookupCode=${encodeURIComponent(lookupCode)}` : "";
    const basePath = locationSlug ? `/public/tenant/${tenantSlug}/location/${locationSlug}` : `/public/tenant/${tenantSlug}`;
    apiRequest<QueueSnapshot>(`${basePath}/queue${query}`)
      .then((data) => { if (active) { hasSnapshotRef.current = true; setSnapshot(data); } })
      .catch((loadError) => { if (active) setError(getErrorMessage(loadError)); });
    const eventSource = new EventSource(`${API_BASE_URL}${basePath}/stream${query}`);
    eventSource.onmessage = (event) => { hasSnapshotRef.current = true; setSnapshot(JSON.parse(event.data) as QueueSnapshot); setError(""); };
    eventSource.onerror = () => {
      if (!hasSnapshotRef.current) {
        setError("Live updates interrupted. Reconnecting…");
      }
    };
    return () => { active = false; eventSource.close(); };
  }, [locationSlug, lookupCode, setError, setSnapshot, tenantSlug]);
}

function getPublicQueuePresentation(snapshot: QueueSnapshot | null, tenantSlug: string, locationSlug?: string) {
  const vendorIsInactive = snapshot ? !snapshot.tenant.isActive : false;
  const locationIsClosed = snapshot?.location ? !snapshot.location.openStatus.isOpen : false;
  const joinUrl = snapshot?.location?.joinUrl || snapshot?.tenant?.joinUrl || buildJoinUrl(window.location.origin, tenantSlug, locationSlug);
  return {
    joinUrl,
    vendorIsInactive,
    locationIsClosed,
    canJoinQueue: isQueueAcceptingJoins(snapshot) && !vendorIsInactive && !locationIsClosed,
    visibleTickets: (snapshot?.nextUp || []).slice(0, 19)
  };
}

function publicBoardStyle(theme: ReturnType<typeof resolveVendorProfileMedia>): CSSProperties {
  return {
    "--public-board-bg": theme?.pageBackgroundColor || "#f5efe6",
    "--public-board-card": theme
      ? hexToRgba(theme.cardBackgroundColor, theme.cardAlpha)
      : "rgba(255, 250, 244, 0.9)",
    "--public-board-border": theme?.cardBorderColor || "rgba(33, 25, 20, 0.12)",
    "--public-board-ink": theme?.headerColor || "#211914",
    "--public-board-body": theme?.bodyColor || "#3f3027",
    "--public-board-muted": theme?.subheaderColor || "#786b61",
    "--public-board-primary": theme?.buttonBackgroundColor || "#ff7a1a",
    "--public-board-primary-ink": theme?.buttonTextColor || "#ffffff",
    backgroundColor: theme?.pageBackgroundColor || undefined,
    backgroundImage: theme?.backgroundImageUrl
      ? `linear-gradient(rgba(255,255,255,0.36), rgba(255,255,255,0.36)), url(${theme.backgroundImageUrl})`
      : undefined
  } as CSSProperties;
}

export default function PublicQueuePage({ initialSnapshot }: { initialSnapshot?: QueueSnapshot } = {}) {
  const { tenantSlug, locationSlug } = useParams<{ tenantSlug: string; locationSlug?: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [publicSnapshot, setSnapshot] = useState<QueueSnapshot | null>(null);
  const snapshot = initialSnapshot ?? publicSnapshot;
  const isVendorBoard = Boolean(initialSnapshot);
  const BoardShell = initialSnapshot ? "div" : Box;
  const BoardLabel = initialSnapshot ? "p" : Text;
  const [error, setError] = useState("");
  const [paymentSyncing, setPaymentSyncing] = useState(false);
  const [clockNow, setClockNow] = useState(() => new Date());
  const [boardTheme] = useState<"light" | "dark">(() => {
    if (typeof window === "undefined") return "light";
    const saved = readPreference("getprio.vendor.theme");
    if (saved === "light" || saved === "dark") return saved;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const lookupCode = searchParams.get("ticket") || "";
  const paymentId = searchParams.get("payment");
  const paymentStatus = searchParams.get("payment_status");
  const tenantSlugValue = tenantSlug || "";
  const { joinUrl, canJoinQueue, visibleTickets } = getPublicQueuePresentation(snapshot, tenantSlugValue, locationSlug);
  const joinQrUrl = `${joinUrl}?source=qr`;
  const theme = resolveVendorProfileMedia(
    snapshot?.publicBoardTheme.theme,
    snapshot?.businessProfileTheme?.theme
  );
  const businessName = snapshot?.tenant?.name || tenantSlugValue || "GetPrio";
  const heroTitle = businessName;
  const queueState = getQueueStateSummary(snapshot);
  const ticketState = getTicketStateSummary(snapshot?.focusTicket?.status);
  const locationState = getLocationStatusSummary(snapshot);
  const clockLabel = formatClock(clockNow, snapshot?.location?.timezone);
  const calendarDate = formatCalendarDate(clockNow, snapshot?.location?.timezone);
  const averageServiceMinutes = snapshot?.tenant.averageServiceMinutes || 5;
  const topTickets = visibleTickets.slice(0, 3);
  const gridTickets = visibleTickets.slice(3, 19);
  const pageStyle = publicBoardStyle(theme);

  useEffect(() => {
    const intervalId = window.setInterval(() => setClockNow(new Date()), isVendorBoard ? 1_000 : 30_000);
    setClockNow(new Date());

    return () => window.clearInterval(intervalId);
  }, [isVendorBoard]);

  usePaymentSync({ locationSlug, navigate, paymentId, paymentStatus, setError, setPaymentSyncing, tenantSlug: tenantSlugValue });
  useQueueSnapshot({ locationSlug, lookupCode, setError, setSnapshot, tenantSlug });

  return (
    <BoardShell className={`public-board-tv-shell${initialSnapshot ? " vendor-queue-board" : ""}`} data-vendor-theme={initialSnapshot ? boardTheme : undefined} style={initialSnapshot ? undefined : pageStyle}>
      <main className="public-board-tv-frame">
        <section className="public-board-tv-screen">
          <header className="public-board-tv-header">
              {theme?.logoUrl ? (
                <div className="public-board-tv-logo withImage">
                  <img alt={`${heroTitle} logo`} src={theme.logoUrl} />
                </div>
              ) : (
                <div className="public-board-tv-logo">
                  <span>{getInitials(heroTitle)}</span>
                </div>
              )}
            <div className="public-board-tv-title">
              <h1>{businessName}</h1>
            </div>
            <div
              aria-label={`${initialSnapshot ? `Date ${calendarDate.day} ${calendarDate.month}. ` : ""}Current time ${clockLabel}. Location ${locationState.label}. Queue ${queueState.label}.`}
              className="public-board-tv-clock"
              role="group"
            >
              {!initialSnapshot ? <div className="public-board-tv-calendar">
                <span>{calendarDate.month}</span>
                <strong>{calendarDate.day}</strong>
              </div> : null}
              <div className="public-board-tv-clock-details">
                <time dateTime={clockNow.toISOString()}>{initialSnapshot ? `${calendarDate.day} ${calendarDate.month} ${clockLabel}` : clockLabel}</time>
                <div className="public-board-tv-clock-statuses">
                  <span>
                    Location <strong>{locationState.label}</strong>
                  </span>
                  <i aria-hidden="true" />
                  <span>
                    Queue <strong>{queueState.label}</strong>
                  </span>
                </div>
              </div>
            </div>
          </header>

          <section className="public-board-tv-main">
            <aside className="public-board-tv-left">
              <section className="public-board-tv-current">
                <div className="public-board-tv-current-inner">
                  <BoardLabel className="public-board-tv-eyebrow">Now serving</BoardLabel>
                  <strong>{snapshot?.current?.ticketNumber || "--"}</strong>
                  <span>{snapshot?.current ? "Please proceed when called" : "Waiting for next ticket"}</span>
                </div>
              </section>

              <section className="public-board-tv-qr">
                <div className="public-board-tv-qr-code">
                  <StyledQRCode size={124} value={joinQrUrl} />
                </div>
                <div>
                  <BoardLabel className="public-board-tv-eyebrow">Join from phone</BoardLabel>
                  <h2>{canJoinQueue ? "Scan to get a queue ticket" : "Queue joins unavailable"}</h2>
                  <p>
                    {canJoinQueue
                      ? "No app install required. Customers can monitor their turn live."
                      : queueState.message}
                  </p>
                </div>
              </section>

              <section className="public-board-tv-stats">
                <div>
                  <span>Tickets served today</span>
                  <strong>{snapshot?.stats?.servedToday ?? 0}</strong>
                </div>
                <div>
                  <span>Currently waiting</span>
                  <strong>{snapshot?.stats?.waitingCount ?? 0}</strong>
                </div>
              </section>
            </aside>

            <section className="public-board-tv-queue">
              <div className="public-board-tv-queue-heading">
                <div>
                  <BoardLabel className="public-board-tv-eyebrow">Public queue list</BoardLabel>
                  <h2>Up next and waiting</h2>
                </div>
                <div className="public-board-tv-count">
                  <span>Next visible</span>
                  <strong>{visibleTickets.length}</strong>
                </div>
              </div>

              {paymentSyncing || error || (lookupCode && snapshot?.focusTicket) ? (
                <div className="public-board-tv-alerts">
                  {paymentSyncing ? <p>Confirming payment and issuing your queue ticket.</p> : null}
                  {error ? <p>{error}</p> : null}
                  {lookupCode && snapshot?.focusTicket ? (
                    <p>
                      Ticket {snapshot.focusTicket.ticketNumber}: {ticketState.message}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className="public-board-tv-next-strip">
                {topTickets.length ? (
                  topTickets.map((ticket) => (
                    <article className="public-board-tv-next-card" key={ticket.id}>
                      <div>{ticket.position}</div>
                      <span>
                        <strong>{ticket.ticketNumber}</strong>
                        <em>{ticket.position === 1 ? "Next customer" : "On deck"}</em>
                      </span>
                    </article>
                  ))
                ) : (
                  <article className="public-board-tv-next-card public-board-tv-empty-next">
                    <div>0</div>
                    <span>
                      <strong>No tickets</strong>
                      <em>The queue is currently empty</em>
                    </span>
                  </article>
                )}
              </div>

              <div className="public-board-tv-ticket-grid">
                {gridTickets.map((ticket) => (
                  <article className="public-board-tv-ticket-card" key={ticket.id}>
                    <div>{ticket.position}</div>
                    <span>
                      <strong>{ticket.ticketNumber}</strong>
                      {isVendorBoard ? (
                        <span className="vendor-board-ticket-meta">
                          <em>Waiting</em>
                          <b>{getEtaLabel(ticket, averageServiceMinutes)}</b>
                        </span>
                      ) : <em>Waiting</em>}
                    </span>
                    {!isVendorBoard ? <b>{getEtaLabel(ticket, averageServiceMinutes)}</b> : null}
                  </article>
                ))}
              </div>
            </section>
          </section>
        </section>
      </main>
    </BoardShell>
  );
}

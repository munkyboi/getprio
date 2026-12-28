import { OtpInputField } from "../components/OtpInputField";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode, type Dispatch, type SetStateAction, type RefCallback,
  type CSSProperties,
  type FormEvent
} from "react";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Group,
  Paper,
  SimpleGrid,
  Stack,
  Text,
  Textarea,
  TextInput,
  Title
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconArrowLeft, IconCheck, IconInfoCircle, IconMapPin } from "@tabler/icons-react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type {
  JoinQueueRequest,
  PublicVendorProfileResponse,
  QueueJoinPaymentResponse,
  QueueJoinPaymentSyncResponse,
  QueueSnapshot,
  RequestJoinOtpResponse,
  TenantSummary,
  VerifyJoinOtpRequest
} from "@shared";
import { API_BASE_URL, ApiError, apiRequest } from "../api/client";
import { useAuth } from "../context/AuthContext";
import PhilippineMobileInput from "../components/PhilippineMobileInput";
import { buildJoinedQueuePathWithTicket } from "../queuePaths";
import { formatDisplayTime, toTimestamp } from "../utils/dates";
import { saveJoinedQueueAccess } from "../utils/joinedQueueAccess";
import { getErrorMessage } from "../utils/errors";
import { getQueueStateSummary, isQueueAcceptingJoins } from "../utils/queueStatus";
import { resolveVendorProfileMedia } from "../utils/vendorTheme";

type JoinQueueFormState = Omit<JoinQueueRequest, "joinChannel" | "turnstileToken">;
const securityCheckRejected = "Verification failed. Please retry the security check.";
const securityCheckUnavailable = "The security check is unavailable. Contact support if you still can't join after reloading.";
export const alternateQueueEntryMessage = "Online queue tickets aren’t available for this location.";
type TurnstileTheme = "light" | "dark" | "auto";
type TurnstileSize = "compact" | "flexible";

function maskSegment(value: string): string {
  if (!value) {
    return "";
  }

  if (value.length === 1) {
    return `${value[0]}****`;
  }

  return `${value[0]}****${value[value.length - 1]}`;
}

function maskEmail(email: string): string {
  const [localPart, domain = ""] = email.split("@");
  const domainParts = domain.split(".").filter(Boolean);
  const visibleSuffix = domainParts[domainParts.length - 1] || "";
  const maskedDomainName = domainParts[0] ? `${domainParts[0][0]}****` : "";

  return `${maskSegment(localPart)}@${maskedDomainName}.${visibleSuffix}`;
}

function maskDeliveryTarget(channel: string, target: string): string {
  if (channel === "email" && target.includes("@")) {
    return maskEmail(target);
  }

  return `ending in ${target.slice(-4)}`;
}

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          appearance?: "always";
          size?: TurnstileSize;
          theme?: TurnstileTheme;
          callback: (token: string) => void;
          "expired-callback": () => void;
          "error-callback": () => void;
        }
      ) => string;
      remove: (widgetId: string) => void;
      reset: (widgetId: string) => void;
    };
  }
}

type QueueTurnstileOptions = {
  siteKey: string;
  theme: TurnstileTheme;
  size: TurnstileSize;
  container: () => HTMLDivElement | null;
  widgetId: { current: string | null };
  retry: boolean;
  onToken: (token: string) => void;
  onExpired: () => void;
  onFailure: () => void;
};

export function mountQueueJoinTurnstile(options: QueueTurnstileOptions): () => void {
  let active = true;
  let failed = false;
  let solved = false;
  let timeoutTimer: number | undefined;
  let script = document.querySelector<HTMLScriptElement>(
    'script[src^="https://challenges.cloudflare.com/turnstile/v0/api.js"]'
  );
  if (options.retry && script && !window.turnstile) {
    script.remove();
    script = null;
  }

  function stop(onStopped: () => void) {
    if (!active || failed) return;
    failed = true;
    window.clearInterval(pollTimer);
    window.clearTimeout(timeoutTimer);
    onStopped();
  }

  const fail = () => stop(options.onFailure);

  function render() {
    const container = options.container();
    if (!active || failed || !container || !window.turnstile || options.widgetId.current) return;
    try {
      options.widgetId.current = window.turnstile.render(container, {
        sitekey: options.siteKey,
        appearance: "always",
        theme: options.theme,
        size: options.size,
        callback: (token) => {
          if (!active || failed) return;
          solved = true;
          window.clearTimeout(timeoutTimer);
          options.onToken(token);
        },
        "expired-callback": () => stop(options.onExpired),
        "error-callback": fail
      });
      window.clearInterval(pollTimer);
      window.clearTimeout(timeoutTimer);
      if (!solved) timeoutTimer = window.setTimeout(fail, 60000);
    } catch {
      fail();
    }
  }

  const createScript = !script && !window.turnstile;
  if (createScript) {
    script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
  }
  script?.addEventListener("load", render);
  script?.addEventListener("error", fail);
  const pollTimer = window.setInterval(render, 250);
  timeoutTimer = window.setTimeout(fail, 15000);
  if (createScript && script) document.head.appendChild(script);
  render();

  return () => {
    active = false;
    window.clearInterval(pollTimer);
    window.clearTimeout(timeoutTimer);
    script?.removeEventListener("load", render);
    script?.removeEventListener("error", fail);
    if (options.widgetId.current && window.turnstile) {
      window.turnstile.remove(options.widgetId.current);
      options.widgetId.current = null;
    }
  };
}

// CUSTOMER JOIN PRESENTATION CONTRACT START
type JoinCsrfRecovery = "required" | "restoring" | "refresh-required";
type GuestSessionCheck = "checking" | "ready" | "failed";

async function readJoinCsrfToken(signal: AbortSignal) {
  const data = await apiRequest<{ csrfToken?: string }>("/auth/csrf", { signal });
  if (typeof data.csrfToken !== "string" || !data.csrfToken.trim()) throw new Error("The security session could not be restored.");
}

export interface JoinQueuePresentationModel {tenantInfo:TenantSummary|null;locationName:string;queueSnapshot:QueueSnapshot|null;form:JoinQueueFormState;setForm:Dispatch<SetStateAction<JoinQueueFormState>>;error:string;submissionError:string;csrfRecovery:JoinCsrfRecovery|null;guestSessionCheck:GuestSessionCheck|null;retryGuestSessionCheck:()=>void;restoreSecuritySession:()=>Promise<void>;submitting:boolean;otp:RequestJoinOtpResponse|null;otpCode:string;setOtpCode:(v:string)=>void;resendLabel:string;resendSecondsRemaining:number;requiresQueuePayment:boolean;canSkipOtp:boolean;queueIntakePaused:boolean;queueStateBadge:ReturnType<typeof getQueueStateSummary>;queueJoinUnavailable:boolean;alternateEntry:boolean;bookingPath:string|null;requiresEmail:boolean;requiresPhone:boolean;pageTitle:string;signedInCustomer:boolean;authLoading:boolean;shouldUseTurnstile:boolean;turnstileConfigured:boolean;turnstileReady:boolean;turnstileError:string;retryTurnstile:()=>void;turnstileContainerRef:RefCallback<HTMLDivElement>;handleSubmit:(event:FormEvent<HTMLFormElement>)=>Promise<void>;handleVerifyOtp:(event?:FormEvent<HTMLFormElement>)=>Promise<void>;resendOtp:()=>Promise<void>;back:string;cancel:()=>void;maskedDeliveryTarget:string;}
// CUSTOMER JOIN PRESENTATION CONTRACT END
export default function JoinQueuePage({renderPresentation,onTicketIssued,turnstileTheme = "auto",enableGuestCsrfRecovery=false}:{renderPresentation?:(model:JoinQueuePresentationModel)=>ReactNode;onTicketIssued?:(path:string,state:unknown)=>void;turnstileTheme?:TurnstileTheme;enableGuestCsrfRecovery?:boolean;}={}) {
  const { tenantSlug, locationSlug } = useParams<{ tenantSlug: string; locationSlug?: string }>();
  const navigate = useNavigate();
  const { key: navigationKey } = useLocation();
  const [searchParams] = useSearchParams();
  const { token, user, loading: authLoading } = useAuth();
  const [turnstileContainer, turnstileContainerRef] = useState<HTMLDivElement | null>(null);
  const [guestSessionAttempt, setGuestSessionAttempt] = useState(0);
  const [guestSessionResult, setGuestSessionResult] = useState<{ scope: string; status: GuestSessionCheck } | null>(null);
  const [turnstileSize, setTurnstileSize] = useState<TurnstileSize | null>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);
  const turnstileTokenRef = useRef("");
  const acceptsTurnstileToken = useRef(false);
  const joinRequestPending = useRef(false);
  const csrfRecoveryRequest = useRef<AbortController | null>(null);
  const [csrfRecoveryState, setCsrfRecoveryState] = useState<{ scope: string; status: JoinCsrfRecovery } | null>(null);
  const [queueContext, setQueueContext] = useState<{ apiBase: string; snapshot: QueueSnapshot } | null>(null);
  const [rejectedAdmissionApiBase, setRejectedAdmissionApiBase] = useState<string | null>(null);
  const [form, setForm] = useState<JoinQueueFormState>({
    customerName: "",
    customerEmail: "",
    customerPhone: "",
    notifyByEmail: true,
    notifyBySms: false,
    notes: ""
  });
  const [error, setError] = useState("");
  const [submissionError, setSubmissionError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [turnstileReady, setTurnstileReady] = useState(false);
  const [turnstileError, setTurnstileError] = useState("");
  const [turnstileAttempt, setTurnstileAttempt] = useState(0);
  const [otp, setOtp] = useState<RequestJoinOtpResponse | null>(null);
  const [otpCode, setOtpCode] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const tenantSlugValue = tenantSlug || "";
  const publicApiBase = locationSlug
    ? `/public/tenant/${tenantSlugValue}/location/${locationSlug}`
    : `/public/tenant/${tenantSlugValue}`;
  const queueSnapshot = queueContext?.apiBase === publicApiBase ? queueContext.snapshot : null;
  const tenantInfo = queueSnapshot?.tenant ?? null;
  const locationName = queueSnapshot?.location?.name || "";
  const resolvedLocationSlug = queueSnapshot?.location?.slug || locationSlug;
  const queueType = queueSnapshot?.location?.queueType || "simple";
  const alternateEntry = queueType !== "simple" || rejectedAdmissionApiBase === publicApiBase;
  const { data: vendorProfile } = useQuery({
    queryKey: ["customer-vendor", tenantSlugValue],
    queryFn: ({ signal }) => apiRequest<PublicVendorProfileResponse>(`/public/vendors/${encodeURIComponent(tenantSlugValue)}`, { signal }),
    enabled: alternateEntry && Boolean(tenantSlugValue && resolvedLocationSlug),
  });
  const vendorPath = `/vendors/${encodeURIComponent(tenantSlugValue)}`;
  const locationQuery = resolvedLocationSlug ? `?${new URLSearchParams({ location: resolvedLocationSlug })}` : "";
  const back = alternateEntry ? `${vendorPath}${locationQuery}` : vendorPath;
  const bookingPath = alternateEntry && resolvedLocationSlug && vendorProfile?.vendor?.capabilities?.booking === true
    && vendorProfile.vendor.locations?.some((location) => location.slug === resolvedLocationSlug)
    ? `${vendorPath}/book${locationQuery}` : null;
  const joinSource = searchParams.get("source")?.toLowerCase() === "qr" ? "qr" : "online";
  const csrfRecoveryScope = `${publicApiBase}:${joinSource}`;
  const csrfRecovery = csrfRecoveryState?.scope === csrfRecoveryScope ? csrfRecoveryState.status : null;
  const turnstileSiteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() || "";
  const shouldUseTurnstile = !authLoading && (joinSource === "qr" || !user) && Boolean(queueSnapshot) && !alternateEntry;
  const turnstileConfigured = Boolean(turnstileSiteKey);
  const securityCheckError = shouldUseTurnstile && !turnstileConfigured ? securityCheckUnavailable : turnstileError;
  const resendAvailableAtMs = otp ? toTimestamp(otp.resendAvailableAt) : 0;
  const resendSecondsRemaining = Math.max(
    0,
    Math.ceil((resendAvailableAtMs - now) / 1000)
  );
  const resendLabel =
    resendSecondsRemaining > 0
      ? `Send new code in ${Math.floor(resendSecondsRemaining / 60)}:${String(
          resendSecondsRemaining % 60
        ).padStart(2, "0")}`
      : "Send new code";
  const requiresQueuePayment = Boolean(
    tenantInfo?.queueFee.enabled && Number(tenantInfo.queueFee.amountCents || 0) > 0
  );
  const canSkipOtp = !form.notifyByEmail && !requiresQueuePayment;
  const queueIntakePaused = Boolean(queueSnapshot?.queueDay?.isPaused);
  const queueStateBadge = getQueueStateSummary(queueSnapshot);
  const queueJoinUnavailable = alternateEntry || !isQueueAcceptingJoins(queueSnapshot);
  const guestQrSession = enableGuestCsrfRecovery && joinSource === "qr" && !user && shouldUseTurnstile && turnstileConfigured;
  const checkGuestSession = guestQrSession && !queueJoinUnavailable && !queueIntakePaused;
  const guestSessionScope = JSON.stringify([navigationKey, publicApiBase, resolvedLocationSlug, guestSessionAttempt]);
  const guestSessionCheck = !checkGuestSession ? null : guestSessionResult?.scope === guestSessionScope
    ? guestSessionResult.status : "checking";
  const guestSessionBlocked = guestQrSession && guestSessionCheck !== "ready";
  const queuePauseMessage =
    queueSnapshot?.queueDay?.pauseReason ||
    "This queue is temporarily paused while the team works through the current line.";
  const queueClosedMessage = queueStateBadge.message;
  const requiresEmail = form.notifyByEmail || (requiresQueuePayment && !form.customerPhone.trim());
  const pageTitle = tenantInfo?.name || tenantSlugValue;
  const signedInCustomer = Boolean(user?.roles?.includes("customer"));
  const requiresPhone = requiresQueuePayment && !form.customerEmail.trim();
  const theme = resolveVendorProfileMedia(
    queueSnapshot?.publicBoardTheme?.theme,
    queueSnapshot?.businessProfileTheme?.theme
  );
  const themeStyle: CSSProperties | undefined = theme
    ? {
        "--vendor-theme-page-bg": theme.pageBackgroundColor,
        "--vendor-theme-card-bg": theme.cardBackgroundColor,
        "--vendor-theme-card-alpha": String(theme.cardAlpha),
        "--vendor-theme-card-border": theme.cardBorderColor,
        "--vendor-theme-header": theme.headerColor,
        "--vendor-theme-subheader": theme.subheaderColor,
        "--vendor-theme-body": theme.bodyColor,
        "--vendor-theme-button-bg": theme.buttonBackgroundColor,
        "--vendor-theme-button-text": theme.buttonTextColor,
        "--vendor-theme-button-border": theme.buttonBorderColor,
        "--vendor-theme-button-border-width": theme.presetId === "sports" ? "0px" : "1px",
        ...(theme.pageBackgroundImageUrl
          ? {
              "--vendor-theme-page-image": `url(${theme.pageBackgroundImageUrl})`,
              "--vendor-theme-page-image-position": "center",
              "--vendor-theme-page-image-repeat": "no-repeat",
              "--vendor-theme-page-image-size": theme.pageBackgroundImageFit
            }
          : {})
      } as CSSProperties
    : undefined;
  const joinedQueueNavigationState = useMemo(
    () => ({
      registrationPrefill: {
        name: form.customerName,
        email: form.customerEmail,
        phone: form.customerPhone
      }
    }),
    [form.customerEmail, form.customerName, form.customerPhone]
  );
  useEffect(() => {
    if (user) {
      setForm((current) => ({
        ...current,
        customerName: current.customerName || user.name || "",
        customerEmail: current.customerEmail || user.email || "",
        customerPhone: current.customerPhone || user.phone || ""
      }));
    }
  }, [user]);

  useEffect(() => {
    if (!tenantSlug) {
      return;
    }

    let active = true;
    let receivedLiveSnapshot = false;

    apiRequest<QueueSnapshot>(`${publicApiBase}/queue`)
      .then((data) => {
        if (!active || receivedLiveSnapshot) {
          return;
        }
        setQueueContext({ apiBase: publicApiBase, snapshot: data });
        setError("");
      })
      .catch((loadError) => {
        if (active && !receivedLiveSnapshot) {
          setError(getErrorMessage(loadError));
        }
      });

    const eventSource = new EventSource(`${API_BASE_URL}${publicApiBase}/stream`);
    eventSource.onmessage = (event) => {
      const data = JSON.parse(event.data) as QueueSnapshot;
      receivedLiveSnapshot = true;
      setQueueContext({ apiBase: publicApiBase, snapshot: data });
      setError("");
    };
    eventSource.onerror = () => {
      setError((current) => current || "Live queue updates interrupted. Reconnecting…");
    };

    return () => {
      active = false;
      eventSource.close();
    };
  }, [publicApiBase, tenantSlug]);

  useEffect(() => {
    if (!tenantSlugValue) {
      return;
    }

    const paymentId = searchParams.get("payment");
    const paymentStatus = searchParams.get("payment_status");
    if (!paymentId) {
      return;
    }

    if (paymentStatus === "cancelled") {
      notifications.show({
        color: "blue",
        icon: <IconInfoCircle size={18} />,
        message: "No ticket was issued.",
        title: "Checkout cancelled"
      });
      return;
    }

    let active = true;
    setSubmitting(true);
    setError("");
    notifications.show({
      color: "blue",
      icon: <IconInfoCircle size={18} />,
      message: "Confirming your queue fee payment...",
      title: "Payment received"
    });

    apiRequest<QueueJoinPaymentSyncResponse>(
      `${publicApiBase}/join-payments/${paymentId}/sync`,
      {
        method: "POST"
      }
    )
      .then((data) => {
        if (!active) {
          return;
        }

        if (data.paid && data.ticket?.lookupCode) {
          const prefill = joinedQueueNavigationState.registrationPrefill;
          saveJoinedQueueAccess(data.ticket.lookupCode, {
            customerEmail: prefill.email,
            customerPhone: prefill.phone,
            customerName: prefill.name
          });
          navigate(
            buildJoinedQueuePathWithTicket(tenantSlugValue, data.ticket.lookupCode, data.payment?.locationSlug ?? locationSlug),
            {
              replace: true,
              state: joinedQueueNavigationState
            }
          );
          return;
        }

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
        }
      })
      .finally(() => {
        if (active) {
          setSubmitting(false);
        }
      });

    return () => {
      active = false;
    };
  }, [joinedQueueNavigationState, locationSlug, navigate, publicApiBase, searchParams, tenantSlugValue]);

  useEffect(() => {
    if (!otp || resendSecondsRemaining <= 0) {
      return undefined;
    }

    const interval = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => {
      window.clearInterval(interval);
    };
  }, [otp, resendSecondsRemaining]);

  useEffect(() => () => {
    csrfRecoveryRequest.current?.abort();
    csrfRecoveryRequest.current = null;
  }, [csrfRecoveryScope]);

  useEffect(() => {
    if (guestSessionCheck !== "checking" || !turnstileContainer) return;

    const controller = new AbortController();
    const finish = (status: GuestSessionCheck) => {
      if (!controller.signal.aborted) setGuestSessionResult({ scope: guestSessionScope, status });
    };
    const timeout = window.setTimeout(() => {
      finish("failed");
      controller.abort();
    }, 12000);

    void readJoinCsrfToken(controller.signal)
      .then(() => finish("ready"))
      .catch((error: unknown) => {
        // The endpoint also returns 401 for guests with no active app session.
        finish(error instanceof ApiError && error.status === 401 ? "ready" : "failed");
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [guestSessionCheck, guestSessionScope, turnstileContainer]);

  const invalidateTurnstile = useCallback(() => {
    acceptsTurnstileToken.current = false;
    turnstileTokenRef.current = "";
    setTurnstileReady(false);
  }, []);

  useEffect(() => {
    if (!turnstileContainer) return;
    const measure = () => setTurnstileSize(turnstileContainer.clientWidth < 300 ? "compact" : "flexible");
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(turnstileContainer);
    return () => observer.disconnect();
  }, [turnstileContainer]);

  useEffect(() => {
    invalidateTurnstile();
    setTurnstileError("");

    if (csrfRecovery || guestSessionBlocked || !shouldUseTurnstile || !turnstileSiteKey || !turnstileContainer || !turnstileSize) return;

    acceptsTurnstileToken.current = true;
    function handleChallengeFailure(message: string) {
      if (!acceptsTurnstileToken.current) return;
      invalidateTurnstile();
      setTurnstileError(message);
    }
    return mountQueueJoinTurnstile({
      siteKey: turnstileSiteKey,
      theme: turnstileTheme,
      size: turnstileSize,
      container: () => turnstileContainer,
      widgetId: turnstileWidgetIdRef,
      retry: turnstileAttempt > 0,
      onToken: (nextToken) => {
        if (!acceptsTurnstileToken.current || !nextToken) return;
        turnstileTokenRef.current = nextToken;
        setTurnstileReady(true);
        setTurnstileError("");
      },
      onExpired: () => handleChallengeFailure("The security check expired. Please retry it."),
      onFailure: () => handleChallengeFailure("Security check could not finish. Retry it, or open this link in your browser.")
    });
  }, [csrfRecovery, guestSessionBlocked, invalidateTurnstile, publicApiBase, shouldUseTurnstile, turnstileSiteKey, turnstileAttempt, turnstileContainer, turnstileSize, turnstileTheme]);

  function retryTurnstile() {
    invalidateTurnstile();
    setTurnstileError("");
    setTurnstileAttempt((attempt) => attempt + 1);
  }

  async function restoreSecuritySession() {
    if (csrfRecovery !== "required" || csrfRecoveryRequest.current) return;

    const controller = new AbortController();
    csrfRecoveryRequest.current = controller;
    setCsrfRecoveryState({ scope: csrfRecoveryScope, status: "restoring" });
    try {
      await readJoinCsrfToken(controller.signal);
      if (controller.signal.aborted) return;

      setSubmissionError("");
      retryTurnstile();
      setCsrfRecoveryState(null);
    } catch {
      if (controller.signal.aborted) return;
      setSubmissionError("Could not restore your security session. Refresh this page and try again. If this keeps happening, sign in again in your browser.");
      setCsrfRecoveryState({ scope: csrfRecoveryScope, status: "refresh-required" });
    } finally {
      if (csrfRecoveryRequest.current === controller) csrfRecoveryRequest.current = null;
    }
  }

  async function requestOtp(body: JoinQueueRequest) {
    const data = await apiRequest<RequestJoinOtpResponse, JoinQueueRequest>(
      `${publicApiBase}/join-otp`, { method: "POST", token, body }
    );
    setOtp(data);
    setOtpCode("");
  }

  async function submitDirectJoin(body: JoinQueueRequest) {
    const data = await apiRequest<QueueJoinPaymentResponse, JoinQueueRequest>(
      `${publicApiBase}/join`, { method: "POST", token, body }
    );

    if (data.ticket?.lookupCode) {
      saveJoinedQueueAccess(data.ticket.lookupCode, {
        customerEmail: form.customerEmail,
        customerPhone: form.customerPhone,
        customerName: form.customerName
      });
      notifications.show({
        color: "teal",
        icon: <IconCheck size={18} />,
        message: "Your ticket has been issued.",
        title: "Joined queue"
      });
      const issuedPath = buildJoinedQueuePathWithTicket(tenantSlugValue, data.ticket.lookupCode, locationSlug);
      if (onTicketIssued) onTicketIssued(issuedPath, joinedQueueNavigationState);
      else navigate(issuedPath, { replace: true, state: joinedQueueNavigationState });
    }
  }

  async function resendOtp() {
    if (!otp || alternateEntry) {
      return;
    }

    setSubmitting(true);
    setSubmissionError("");

    try {
      const data = await apiRequest<RequestJoinOtpResponse>(
        `${publicApiBase}/join-otp/${otp.otpId}/resend`,
        {
          method: "POST"
        }
      );
      setOtp(data);
      setOtpCode("");
    } catch (submitError) {
      setSubmissionError(getErrorMessage(submitError));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (authLoading || submitting || joinRequestPending.current || otp || csrfRecovery || alternateEntry || guestSessionBlocked) return;
    if (queueJoinUnavailable || queueIntakePaused) {
      setSubmissionError(queueJoinUnavailable ? queueClosedMessage : queuePauseMessage);
      return;
    }

    const turnstileToken = shouldUseTurnstile ? turnstileTokenRef.current : undefined;
    if (shouldUseTurnstile && !turnstileToken) {
      setSubmissionError(turnstileConfigured ? "Please complete the security check before joining." : securityCheckUnavailable);
      return;
    }

    const body: JoinQueueRequest = { ...form, joinChannel: joinSource, turnstileToken };
    joinRequestPending.current = true;
    if (shouldUseTurnstile) invalidateTurnstile();
    setSubmitting(true);
    setSubmissionError("");

    try {
      if (canSkipOtp) await submitDirectJoin(body);
      else await requestOtp(body);
    } catch (submitError) {
      if (submitError instanceof ApiError && submitError.status === 409 && submitError.code === "QUEUE_TYPE_ADMISSION_REQUIRED") {
        setRejectedAdmissionApiBase(publicApiBase);
      } else if (shouldUseTurnstile && submitError instanceof ApiError && submitError.status === 400 && submitError.message === securityCheckRejected) {
        setTurnstileError(securityCheckRejected);
      } else {
        setSubmissionError(getErrorMessage(submitError));
        if (enableGuestCsrfRecovery && !user && !canSkipOtp
          && submitError instanceof ApiError && submitError.status === 403 && submitError.code === "CSRF_VALIDATION_FAILED") {
          setCsrfRecoveryState({ scope: csrfRecoveryScope, status: "required" });
        } else if (shouldUseTurnstile) {
          retryTurnstile();
        }
      }
    } finally {
      joinRequestPending.current = false;
      setSubmitting(false);
    }
  }

  const handleVerifyOtp = useCallback(async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();

    if (submitting || queueJoinUnavailable || !otp) {
      return;
    }

    setSubmitting(true);
    setSubmissionError("");

    try {
      const data = await apiRequest<QueueJoinPaymentResponse, VerifyJoinOtpRequest>(
        `${publicApiBase}/join-otp/verify`,
        {
          method: "POST",
          body: {
            otpId: otp.otpId,
            code: otpCode
          }
        }
      );

      if (data.requiresPayment && data.checkoutSession?.checkoutUrl) {
        notifications.show({
          color: "blue",
          icon: <IconInfoCircle size={18} />,
          message: `Opening checkout for ${data.queueFee.displayAmount}...`,
          title: "Queue fee required"
        });
        window.location.href = data.checkoutSession.checkoutUrl;
        return;
      }

      if (data.ticket?.lookupCode) {
        saveJoinedQueueAccess(data.ticket.lookupCode, {
          customerEmail: form.customerEmail,
          customerPhone: form.customerPhone,
          customerName: form.customerName
        });
        notifications.show({
          color: "teal",
          icon: <IconCheck size={18} />,
          message: "Your ticket has been issued.",
          title: "Joined queue"
        });
        const issuedPath = buildJoinedQueuePathWithTicket(tenantSlugValue, data.ticket.lookupCode, locationSlug);
        if (onTicketIssued) onTicketIssued(issuedPath, joinedQueueNavigationState);
        else navigate(issuedPath, { replace: true, state: joinedQueueNavigationState });
        return;
      }

      notifications.show({
        color: "blue",
        icon: <IconInfoCircle size={18} />,
        message: "Your join request is being processed.",
        title: "Join request submitted"
      });
    } catch (submitError) {
      setSubmissionError(getErrorMessage(submitError));
    } finally {
      setSubmitting(false);
    }
  }, [form.customerEmail, form.customerName, form.customerPhone, joinedQueueNavigationState, locationSlug, navigate, onTicketIssued, otp, otpCode, publicApiBase, tenantSlugValue, submitting, queueJoinUnavailable]);


  if(renderPresentation)return renderPresentation({tenantInfo,locationName,queueSnapshot,form,setForm,error,submissionError,csrfRecovery,guestSessionCheck,retryGuestSessionCheck:()=>setGuestSessionAttempt(attempt=>attempt+1),restoreSecuritySession,submitting,otp,otpCode,setOtpCode,resendLabel,resendSecondsRemaining,requiresQueuePayment,canSkipOtp,queueIntakePaused,queueStateBadge,queueJoinUnavailable,alternateEntry,bookingPath,requiresEmail,requiresPhone,pageTitle,signedInCustomer,authLoading,shouldUseTurnstile,turnstileConfigured,turnstileReady,turnstileError:securityCheckError,retryTurnstile,turnstileContainerRef,handleSubmit,handleVerifyOtp,resendOtp,back,cancel:()=>navigate("/"),maskedDeliveryTarget:otp?maskDeliveryTarget(otp.deliveryChannel,otp.deliveryTarget):""});

  if (alternateEntry || !queueSnapshot) {
    return <Stack className="vendor-profile-page join-queue-page" style={themeStyle}>
      <div className="join-queue-frame">
        <Paper className="vendor-hero-shell join-queue-card" p={{ base: "lg", sm: "xl" }}>
          <Stack gap="md">
            <Title order={1}>{pageTitle}</Title>
            {locationName ? <Text>{locationName}</Text> : null}
            {alternateEntry ? <Alert color="blue" icon={<IconInfoCircle size={18} />}>{alternateQueueEntryMessage}</Alert>
              : error ? <Alert color="red">{error}</Alert> : <Text role="status">Loading queue…</Text>}
            <Group>
              {bookingPath ? <Button component={Link} to={bookingPath}>Book services</Button> : null}
              <Button component={Link} to={back} variant={bookingPath ? "outline" : "filled"}>View vendor</Button>
            </Group>
          </Stack>
        </Paper>
      </div>
    </Stack>;
  }

  let legacySecurityFeedback: ReactNode = null;
  if (shouldUseTurnstile && !turnstileReady && !queueJoinUnavailable && !submitting) {
    if (securityCheckError) {
      legacySecurityFeedback = <Alert color="red"><Stack gap="xs"><Text>{securityCheckError}</Text>{turnstileConfigured ? <Button type="button" variant="outline" onClick={retryTurnstile}>Retry security check</Button> : null}</Stack></Alert>;
    } else {
      legacySecurityFeedback = <output>Preparing security check…</output>;
    }
  }
  let legacyJoinButtonLabel = canSkipOtp ? "Get priority number" : "Send verification code";
  if (submitting) legacyJoinButtonLabel = canSkipOtp ? "Joining..." : "Sending code...";
  else if (authLoading) legacyJoinButtonLabel = "Checking your session…";

  return (
    <Stack className="vendor-profile-page join-queue-page" gap="lg" style={themeStyle}>
      <div className="join-queue-frame">
        <Button
          className="join-queue-back"
          color="dark"
          component={Link}
          leftSection={<IconArrowLeft size={18} />}
          to={`/vendors/${tenantSlugValue}`}
          variant="subtle"
        >
          Back to vendor
        </Button>

        <Paper className="vendor-hero-shell join-queue-card" p={{ base: "lg", sm: "xl", md: 48 }}>
          <Stack gap="xl">
            <header className="join-queue-header">
              <Stack gap="sm">
                <Text className="vendor-hero-kicker">Join queue</Text>
                <Title className="vendor-hero-title join-queue-title" order={1}>
                  {pageTitle}
                </Title>
                <Text className="vendor-hero-description">
                  Enter your details to get a priority number for this branch.
                </Text>
              </Stack>

              <Paper className="booking-detail-services-card join-queue-status-card" p="md">
                <Stack gap="sm">
                  <Group className="join-queue-status-top" gap="sm" justify="space-between" wrap="nowrap">
                    {locationName ? (
                      <Group gap="xs" wrap="nowrap">
                        <IconMapPin aria-hidden="true" size={18} />
                        <Text fw={800}>{locationName}</Text>
                      </Group>
                    ) : null}
                    <Badge
                      className="join-queue-status-badge"
                      color={queueStateBadge.color}
                      radius="xl"
                      size="lg"
                      variant="light"
                    >
                      {queueStateBadge.label}
                    </Badge>
                  </Group>
                  <Text className="join-queue-status-message" size="sm">
                    {queueStateBadge.message}
                  </Text>
                </Stack>
              </Paper>
            </header>

            <div className="join-queue-form-section">
              <Stack gap="md">
                <div>
                  <Title className="join-queue-form-title" order={2}>
                    {otp ? "Verify your queue join" : "Your details"}
                  </Title>
                  <Text className="join-queue-form-intro" c="dimmed" mt={4} size="sm">
                    {otp
                      ? "Enter the code below to continue to checkout and finish joining the queue."
                      : signedInCustomer
                        ? "Your saved contact details are prefilled. Changes here only apply to this queue visit."
                        : "We use these details to identify your ticket and send queue updates."}
                  </Text>
                </div>
            {!form.notifyByEmail && !requiresQueuePayment ? (
              <Text c="dimmed" size="sm">
                Email verification is skipped when almost-next email alerts are off.
              </Text>
            ) : null}
            {requiresQueuePayment && tenantInfo ? (
              <Alert color="blue" icon={<IconInfoCircle size={18} />} radius="md" variant="light">
                A queue fee of {tenantInfo.queueFee.displayAmount} is required to join. We will verify your
                contact details before opening secure checkout. Your ticket is issued only after payment is
                confirmed.
              </Alert>
            ) : null}
            {queueIntakePaused ? (
              <Alert color="yellow" icon={<IconInfoCircle size={18} />} radius="md" variant="light">
                We are temporarily pausing new joins for this queue while the team catches up with the current line.
                {queueSnapshot?.queueDay?.pauseReason ? ` ${queueSnapshot.queueDay.pauseReason}.` : ""}
                {" "}Please check back shortly.
              </Alert>
            ) : null}
            {queueJoinUnavailable && !queueIntakePaused ? (
              <Alert color="red" icon={<IconInfoCircle size={18} />} radius="md" variant="light">
                {queueStateBadge.message}
              </Alert>
            ) : null}
            {otp ? (
              <form onSubmit={handleVerifyOtp}>
                <Stack gap="md">
                  <Paper className="finazze-soft-panel" p="md">
                    <Text className="finazze-section-label">Verification code</Text>
                    <Text>
                      We sent a 6-digit code to your {otp.deliveryChannel}{" "}
                      {maskDeliveryTarget(otp.deliveryChannel, otp.deliveryTarget)}.
                    </Text>
                    <Text c="dimmed" size="sm">
                      It expires at {formatDisplayTime(otp.expiresAt)}.
                    </Text>
                  </Paper>
                  <OtpInputField
                    label="Verification code"
                    name="otpCode"
                    value={otpCode}
                    onChange={setOtpCode}
                    onVerify={() => handleVerifyOtp()}
                    verificationKey={otp.otpId}
                    disabled={submitting || queueJoinUnavailable}
                  />
                  {submissionError || error ? <Alert color="red">{submissionError || error}</Alert> : null}
                  <Button
                    className="vendor-theme-button join-queue-primary-action"
                    color="dark"
                    disabled={submitting || queueJoinUnavailable || otpCode.length !== 6}
                    type="submit"
                  >
                    {submitting ? "Verifying..." : "Verify and join queue"}
                  </Button>
                  <SimpleGrid cols={{ base: 1, sm: 2 }}>
                    <Button
                      color="dark"
                      disabled={submitting || resendSecondsRemaining > 0}
                      onClick={resendOtp}
                      type="button"
                      variant="outline"
                    >
                      {resendLabel}
                    </Button>
                    <Button
                      color="dark"
                      disabled={submitting}
                      onClick={() => navigate("/")}
                      type="button"
                      variant="subtle"
                    >
                      Cancel
                    </Button>
                  </SimpleGrid>
                </Stack>
              </form>
            ) : (
              <form onSubmit={handleSubmit}>
                <Stack gap="md">
                  <TextInput
                    name="customerName"
                    required
                    label="Name"
                    autoComplete="name"
                    value={form.customerName}
                    onChange={(event) => setForm((current) => ({ ...current, customerName: event.target.value }))}
                  />
                  <TextInput
                    name="customerEmail"
                    label="Email"
                    autoComplete="email"
                    required={requiresEmail}
                    type="email"
                    value={form.customerEmail}
                    onChange={(event) => setForm((current) => ({ ...current, customerEmail: event.target.value }))}
                  />
                  <PhilippineMobileInput
                    name="customerPhone"
                    label="Phone"
                    autoComplete="tel"
                    required={requiresPhone}
                    value={form.customerPhone}
                    onChange={(nextValue) => setForm((current) => ({ ...current, customerPhone: nextValue }))}
                  />
                  <Textarea
                    name="notes"
                    label="Notes"
                    minRows={3}
                    value={form.notes}
                    onChange={(event) => setForm((current) => ({ ...current, notes: event.target.value }))}
                  />
                  <Checkbox
                    name="notifyByEmail"
                    checked={form.notifyByEmail}
                    label="Email me when I am almost next in line"
                    onChange={(event) =>
                      setForm((current) => ({ ...current, notifyByEmail: event.target.checked }))
                    }
                  />
                  {shouldUseTurnstile ? (
                    <Paper className="finazze-soft-panel" p="md">
                      {turnstileConfigured ? <div ref={turnstileContainerRef} /> : null}
                      {legacySecurityFeedback}
                    </Paper>
                  ) : null}
                  {submissionError || error ? <Alert color="red">{submissionError || error}</Alert> : null}
                  <Button
                    className="vendor-theme-button customer-primary-action join-queue-primary-action"
                    color="dark"
                    disabled={submitting || authLoading || queueJoinUnavailable || (shouldUseTurnstile && !turnstileReady)}
                    size="lg"
                    type="submit"
                  >
                    {legacyJoinButtonLabel}
                  </Button>
                </Stack>
              </form>
            )}
              </Stack>
            </div>
          </Stack>
        </Paper>
      </div>
    </Stack>
  );
}

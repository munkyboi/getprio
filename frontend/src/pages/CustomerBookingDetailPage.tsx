import { type FormEvent, type ReactNode, type Dispatch, type SetStateAction, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {  Alert, Badge, Button, Card, Container, FileInput, Group, Image, Modal, Paper, ScrollArea, SimpleGrid,  Stack, Text, Textarea, TextInput, ThemeIcon, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertCircle, IconArrowLeft, IconBuildingBank, IconBuildingStore, IconCalendar, IconCircleCheck, IconExternalLink, IconEye, IconReceipt, IconStar, IconTicket, IconUpload,  IconX } from "@tabler/icons-react";
import { Link, Navigate,  useParams } from "react-router-dom";
import type {
  BookingPaymentProofAccessResponse,
  BookingStatus,
  CancelCustomerBookingResponse,
  CustomerBookingDetailResponse,
  CustomerBookingSummary,
  CustomerBookingResponse,
  CustomerVisitReview,
  CustomerVisitReviewStatus,
  PublicBoardThemeSettings,
  PublicVendorProfile,
  PublicVendorProfileResponse,
  QueueSnapshot,
  SubmitBookingPaymentProofRequest
} from "@shared";
import { customerTicketStatus } from "../customer/utils/customerTicketStatus";
import { ApiError, apiRequest, runtimeApiBaseUrl } from "../api/client";
import { customerAccountApi } from "../api/customerAccount";
import ResourceErrorState from "../components/ResourceErrorState";
import FiveStarRatingInput from "../components/FiveStarRatingInput";

import { useAuth } from "../context/AuthContext";
import { buildJoinedQueuePathWithTicket } from "../queuePaths";
import {
  formatBookingScheduleDate,
  formatBookingScheduleTimeRange,
  formatDateTime,
  formatDisplayTime,
  toTimestamp
} from "../utils/dates";
import { getErrorMessage } from "../utils/errors";
import { showCustomerError } from "../utils/customerNotifications";
import { buildVendorThemeMediaStyle, buildVendorThemeStyle, resolveVendorProfileMedia } from "../utils/vendorTheme";

function getBookingBadgeColor(status: BookingStatus): "gray" | "red" | "yellow" | "orange" | "teal" | "blue" {
  switch (status) {
    case "pending":
      return "yellow";
    case "confirmed":
      return "teal";
    case "rescheduled":
      return "blue";
    case "completed":
    case "reviewed":
      return "gray";
    case "canceled":
      return "red";
    case "disputed":
      return "orange";
    default:
      return "gray";
  }
}

function canCancel(status: BookingStatus, checkedInAt: string | Date | null, linkedTicket: unknown) {
  return ["pending", "confirmed", "rescheduled"].includes(status) && !checkedInAt && !linkedTicket;
}

function canSubmitPaymentProof(
  status: BookingStatus,
  checkedInAt: string | Date | null,
  linkedTicket: unknown,
  hasProof: boolean,
  serviceManualPaymentRequired: boolean
) {
  return serviceManualPaymentRequired && ["pending", "confirmed", "rescheduled"].includes(status) && !checkedInAt && !linkedTicket && !hasProof;
}

function formatBytes(sizeBytes: number | null) {
  if (!sizeBytes) {
    return "Unknown size";
  }

  if (sizeBytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  }

  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatPaymentAmount(amountCents: number, currency: string) {
  return new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency,
    minimumFractionDigits: 2
  }).format(amountCents / 100);
}

function formatDurationLabel(startValue: string | Date, endValue: string | Date) {
  const start = toTimestamp(startValue);
  const end = toTimestamp(endValue);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return "Schedule set";
  }

  const totalMinutes = Math.round((end - start) / 60000);
  if (totalMinutes < 60) {
    return `${totalMinutes} min`;
  }

  const hours = totalMinutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hr${hours === 1 ? "" : "s"}`;
}

function formatPhilippineMobileNumber(value: string | null | undefined) {
  const digits = (value || "").replace(/\D/g, "");
  const local = digits.startsWith("63")
    ? `0${digits.slice(2)}`
    : digits.length === 10 && digits.startsWith("9")
      ? `0${digits}`
      : digits;

  if (/^09\d{9}$/.test(local)) {
    return `(${local.slice(0, 4)}) ${local.slice(4, 7)}-${local.slice(7)}`;
  }

  return value || "Mobile number unavailable";
}

function formatCheckInCountdown(milliseconds: number) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  if (seconds >= 86400) {
    const days = Math.ceil(seconds / 86400);
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  if (seconds >= 3600) {
    const hours = Math.ceil(seconds / 3600);
    return `${hours}h`;
  }
  if (seconds >= 60) {
    const minutes = Math.ceil(seconds / 60);
    return `${minutes}m`;
  }
  return `${seconds}s`;
}

// CUSTOMER PRESENTATION CONTRACT START
export function mergeOwnedBookingSummary(current: CustomerBookingDetailResponse["booking"] | null, next: CustomerBookingSummary): CustomerBookingDetailResponse["booking"] | null {
  if (!current || current.id !== next.id || current.tenantId !== next.tenantId) return current;
  return { ...current, ...next, customerName: current.customerName, customerEmail: current.customerEmail, customerPhone: current.customerPhone };
}

export function selectLinkedBookingFocusTicket(
  snapshot: QueueSnapshot,
  booking: Pick<CustomerBookingDetailResponse["booking"], "tenantSlug" | "locationSlug" | "linkedTicket">,
) {
  const linked = booking.linkedTicket;
  if (!linked || snapshot.tenant.slug !== booking.tenantSlug || snapshot.location?.slug !== booking.locationSlug) return null;
  if (String(snapshot.focusTicket?.id) !== String(linked.id) || snapshot.focusTicket?.lookupCode !== linked.lookupCode) return null;
  return snapshot.focusTicket;
}

export function parseOwnedBookingStreamDetail(
  raw: string,
  expected: Pick<CustomerBookingDetailResponse["booking"], "id" | "tenantId" | "locationId" | "tenantSlug" | "locationSlug" | "reference">,
): CustomerBookingDetailResponse["booking"] | null {
  try {
    const booking = (JSON.parse(raw) as CustomerBookingDetailResponse).booking;
    if (!booking || String(booking.id) !== String(expected.id) ||
      String(booking.tenantId) !== String(expected.tenantId) ||
      String(booking.locationId) !== String(expected.locationId) ||
      booking.tenantSlug !== expected.tenantSlug || booking.locationSlug !== expected.locationSlug ||
      booking.reference !== expected.reference ||
      typeof booking.customerEmail !== "string" || typeof booking.status !== "string" ||
      !Number.isFinite(Date.parse(String(booking.updatedAt)))) return null;
    return booking;
  } catch {
    return null;
  }
}

function isCustomerVisitReviewStatus(value: unknown): value is CustomerVisitReviewStatus {
  if (!value || typeof value !== "object") return false;
  const status = value as Partial<CustomerVisitReviewStatus>;
  if (typeof status.eligible !== "boolean") return false;
  if (status.rating === null) return true;
  if (!status.rating || typeof status.rating !== "object") return false;
  const rating = status.rating as Partial<CustomerVisitReview>;
  return (typeof rating.id === "string" || typeof rating.id === "number")
    && typeof rating.stars === "number" && Number.isInteger(rating.stars) && rating.stars >= 1 && rating.stars <= 5
    && (rating.comment === undefined || rating.comment === null || typeof rating.comment === "string")
    && (rating.created_at === undefined || rating.created_at === null || typeof rating.created_at === "string")
    && (rating.vendor_reply === undefined || rating.vendor_reply === null || typeof rating.vendor_reply === "string");
}

export function parseOwnedBookingStreamResponse(
  raw: string,
  expected: Parameters<typeof parseOwnedBookingStreamDetail>[1],
): CustomerBookingDetailResponse | null {
  const booking = parseOwnedBookingStreamDetail(raw, expected);
  if (!booking) return null;
  try {
    const { ratingStatus } = JSON.parse(raw) as Partial<CustomerBookingDetailResponse>;
    return isCustomerVisitReviewStatus(ratingStatus) ? { booking, ratingStatus } : null;
  } catch {
    return null;
  }
}

export function bookingStreamRetryDelay(attempt: number, retryAt = 0, now = Date.now()) {
  return Math.max(Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5)), retryAt - now, 0);
}

export interface CustomerBookingDetailPresentationModel {
 booking: CustomerBookingDetailResponse["booking"]; vendorProfile: PublicVendorProfile|null; vendorTheme: PublicBoardThemeSettings|null;
 error:string; busy:boolean; proofBusy:boolean; arrivalBusy:boolean; proofViewBusy:boolean;
 cancellationAllowed:boolean; proofSubmissionAllowed:boolean; isGroupFundedBooking:boolean;
 linkedQueuePath:string; checkInActionLabel:string; customerArrivalAvailable:boolean;
 linkedQueueStatus:ReturnType<typeof customerTicketStatus>|null;
 totalBookingHoursLabel:string; bookingTotalFeeDisplay:string;
 services:Array<{serviceName:string;serviceSlug:string;bookingQuantity:number;scheduledStartAt:string|Date;scheduledEndAt:string|Date;priceAmountCents:number|null;currency:string;imageUrl:string}>;
 reason:string; setReason:Dispatch<SetStateAction<string>>; cancelModalOpen:boolean;setCancelModalOpen:Dispatch<SetStateAction<boolean>>;handleCancel:(event?:FormEvent<HTMLFormElement>)=>Promise<void>;
 paymentReference:string;setPaymentReference:Dispatch<SetStateAction<string>>; paymentProofFile:File|null;setPaymentProofFile:Dispatch<SetStateAction<File|null>>;handleSubmitPaymentProof:()=>Promise<void>;
 proofModalOpen:boolean;setProofModalOpen:Dispatch<SetStateAction<boolean>>;proofAccessUrl:string;handleViewPaymentProof:()=>Promise<void>;
 markArrival:()=>Promise<void>;refresh:()=>void;
 ratingStars:number;setRatingStars:Dispatch<SetStateAction<number>>;ratingComment:string;setRatingComment:Dispatch<SetStateAction<string>>;ratingStatus:CustomerVisitReviewStatus|null;submitVendorRating:()=>Promise<void>;
}
// CUSTOMER PRESENTATION CONTRACT END
export function createBookingScopeGate() {
  let active = false;
  let generation = 0;
  let epoch = 0;
  return {
    mount() { active = true; },
    unmount() { active = false; generation += 1; epoch += 1; },
    capture() { return epoch; },
    sameScope(value: number) { return active && value === epoch; },
    invalidate() { generation += 1; },
    begin() { return ++generation; },
    current(request?: number) { return active && (request === undefined || request === generation); }
  };
}
export function bookingDetailScopeKey(bookingId: string, token: string, userId: string | null, loading: boolean): string {
  return JSON.stringify([bookingId, token, userId, loading]);
}
type CustomerBookingDetailPageProps = {renderUnavailable?:(model:{error:string;status:number|null;backTo:string;onRetry:()=>void})=>ReactNode;renderPresentation?:(model:CustomerBookingDetailPresentationModel)=>ReactNode;renderLoading?:()=>ReactNode};
export default function CustomerBookingDetailPage(props: CustomerBookingDetailPageProps = {}) {
  const { bookingId = "" } = useParams<{ bookingId: string }>();
  const { token, user, loading } = useAuth();
  // A new observed identity or route gets a fresh component before it can render.
  const scope = bookingDetailScopeKey(bookingId, token, user?.id || null, loading);
  return <OwnedBookingDetail key={scope} {...props} />;
}
function OwnedBookingDetail({renderPresentation,renderUnavailable,renderLoading}: CustomerBookingDetailPageProps) {
  const { bookingId = "" } = useParams<{ bookingId: string }>();

  const { token, user, loading: authLoading } = useAuth();
  const gate = useRef(createBookingScopeGate()).current;
  useLayoutEffect(() => { gate.mount(); return () => gate.unmount(); }, [gate]);
  const isCurrent = (scope: number) => gate.sameScope(scope);
  const [booking, setBooking] = useState<CustomerBookingDetailResponse["booking"] | null>(null);
  const bookingRef = useRef(booking);
  bookingRef.current = booking;
  const [linkedQueue, setLinkedQueue] = useState<{ scope: string; ticket: NonNullable<QueueSnapshot["focusTicket"]> } | null>(null);
  const [reason, setReason] = useState("");
  const [paymentReference, setPaymentReference] = useState("");
  const [paymentProofFile, setPaymentProofFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(true);
  const [responseStatus, setResponseStatus] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [proofBusy, setProofBusy] = useState(false);
  const [arrivalBusy, setArrivalBusy] = useState(false);
  const [proofViewBusy, setProofViewBusy] = useState(false);
  const [proofModalOpen, setProofModalOpen] = useState(false);
  const [proofAccessUrl, setProofAccessUrl] = useState("");
  const [error, setError] = useState("");
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [vendorTheme, setVendorTheme] = useState<PublicBoardThemeSettings | null>(null);
  const [vendorProfile, setVendorProfile] = useState<PublicVendorProfile | null>(null);
  const [serviceImagePreview, setServiceImagePreview] = useState<{ name: string; imageUrl: string } | null>(null);
  const [currentTime, setCurrentTime] = useState(() => Date.now());
  const [ratingStars, setRatingStars] = useState(0);
  const [ratingComment, setRatingComment] = useState("");
  const [ratingStatus, setRatingStatus] = useState<CustomerVisitReviewStatus | null>(null);

  async function markArrival() {
    if (!booking || !token || arrivalBusy) return;
    const actionScope = gate.capture();
    setArrivalBusy(true);
    try {
      const data = await apiRequest<CustomerBookingResponse>(`/account/bookings/${booking.id}/arrival`, { method: "POST", token });
      if (!isCurrent(actionScope)) return;
      if (data.booking.id !== booking.id || data.booking.tenantId !== booking.tenantId) throw new Error("Booking response does not match this page.");
      gate.invalidate();
      setBooking(current => mergeOwnedBookingSummary(current, data.booking));
      notifications.show({ title: "Arrival recorded", message: "Your queue ticket is ready. The vendor can call it at or after your booked time.", color: "teal" });
    } catch (arrivalError) {
      if (!isCurrent(actionScope)) return;
      showCustomerError(getErrorMessage(arrivalError), "Could not record arrival");
      await loadBooking();
    } finally {
      if (isCurrent(actionScope)) setArrivalBusy(false);
    }
  }

  const loadBooking = useCallback(async (options: { showLoading?: boolean; signal?: AbortSignal } = {}) => {
    if (!token || !bookingId) {
      return null;
    }

    const generation = gate.begin();
    if (options.showLoading) {
      setLoading(true);
    }

    try {
      const data = await apiRequest<CustomerBookingDetailResponse>(`/account/bookings/${bookingId}`, { token, signal: options.signal });
      if (!gate.current(generation) || options.signal?.aborted) return null;
      if (String(data.booking.id) !== bookingId) throw new Error("Booking does not match this page.");
      setBooking(data.booking);
      setRatingStatus(isCustomerVisitReviewStatus(data.ratingStatus) ? data.ratingStatus : null);
      setError("");
      setResponseStatus(null);
      return { ok: true as const };
    } catch (loadError) {
      if (!gate.current(generation) || options.signal?.aborted) return null;
      if (loadError instanceof ApiError && [401, 403, 404].includes(loadError.status)) {
        setBooking(null);
        setRatingStatus(null);
      }
      setResponseStatus(loadError instanceof ApiError ? loadError.status : null);
      setError(getErrorMessage(loadError));
      return { ok: false as const, error: loadError };
    } finally {
      if (gate.current(generation)) {
        setLoading(false);
      }
    }
  }, [bookingId, gate, token]);

  async function submitVendorRating() {
    if (!token || !booking || !ratingStars || !ratingStatus?.eligible || ratingStatus.rating) return;
    const actionScope = gate.capture();
    setBusy(true);
    try {
      const data = await apiRequest<{ rating: CustomerVisitReview }>(`/account/bookings/${booking.id}/rating`, { method: "POST", token, body: { stars: ratingStars, comment: ratingComment } });
      if (!isCurrent(actionScope)) return;
      gate.invalidate(); // A GET started before this POST must not restore the unreviewed form.
      setRatingStatus({ eligible: true, rating: data.rating });
      notifications.show({ color: "teal", title: "Rating submitted", message: "Thank you for rating this vendor." });
    } catch (ratingError) {
      if (isCurrent(actionScope)) {
        showCustomerError(getErrorMessage(ratingError), "Could not submit rating");
        if (ratingError instanceof ApiError && ratingError.status === 409) await loadBooking();
      }
    }
    finally { if (isCurrent(actionScope)) setBusy(false); }
  }

  useEffect(() => {
    if (!token || !bookingId) return undefined;
    let active = true;
    let finished = false;
    let attempts = 0;
    let retryAt = 0;
    let timer: number | null = null;
    let controller: AbortController | null = null;
    const clearTimer = () => { if (timer !== null) { window.clearTimeout(timer); } timer = null; };
    const schedule = (delay: number) => {
      clearTimer();
      if (!active || finished || document.hidden) return;
      timer = window.setTimeout(() => { timer = null; void read(); }, Math.max(delay, retryAt - Date.now(), 0));
    };
    const read = async () => {
      if (!active || finished || document.hidden) return;
      if (bookingRef.current) { finished = true; clearTimer(); return; }
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const result = await loadBooking({ showLoading: attempts === 0, signal: current.signal });
      if (!active || current.signal.aborted) return;
      if (!result) { if (!bookingRef.current) { schedule(bookingStreamRetryDelay(attempts++, retryAt)); } return; }
      if (controller === current) controller = null;
      if (result.ok) { finished = true; return; }
      const failure = result.error;
      if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) { finished = true; return; }
      if (failure instanceof ApiError && failure.status === 429) retryAt = Math.max(retryAt, failure.retryAt || 0);
      schedule(bookingStreamRetryDelay(attempts++, retryAt));
    };
    const onVisibility = () => {
      if (document.hidden) { clearTimer(); controller?.abort(); gate.invalidate(); }
      else if (!finished && !bookingRef.current) schedule(0);
    };
    document.addEventListener("visibilitychange", onVisibility);
    void read();
    return () => {
      active = false; clearTimer(); controller?.abort(); gate.invalidate();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [bookingId, gate, loadBooking, token]);

  useEffect(() => {
    const expected = bookingRef.current;
    if (!token || !expected) return undefined;
    let active = true;
    let terminal = false;
    let attempts = 0;
    let retryAt = 0;
    let timer: number | null = null;
    let controller: AbortController | null = null;
    let source: EventSource | null = null;
    const scope = gate.capture();
    const closeStream = () => { source?.close(); source = null; };
    const clearTimer = () => { if (timer !== null) { window.clearTimeout(timer); } timer = null; };
    const scheduleRead = (delay: number) => {
      clearTimer();
      if (!active || terminal || document.hidden) return;
      timer = window.setTimeout(() => { timer = null; void readBooking(); }, Math.max(delay, retryAt - Date.now(), 0));
    };
    const startStream = () => {
      if (!active || terminal || document.hidden || source) return;
      const stream = new EventSource(`${runtimeApiBaseUrl()}/account/bookings/${encodeURIComponent(expected.id)}/stream`, { withCredentials: true });
      source = stream;
      stream.addEventListener("booking", (event) => {
        if (!active || source !== stream || !gate.sameScope(scope)) return;
        const next = parseOwnedBookingStreamResponse((event as MessageEvent).data, expected);
        if (!next) { recover(); return; }
        const currentBooking = bookingRef.current;
        if (currentBooking && toTimestamp(next.booking.updatedAt) < toTimestamp(currentBooking.updatedAt)) return;
        gate.invalidate(); // Fence an older in-flight GET before applying the stream snapshot.
        setBooking(current => current && toTimestamp(next.booking.updatedAt) >= toTimestamp(current.updatedAt) ? next.booking : current);
        setRatingStatus(next.ratingStatus);
        setError("");
        setResponseStatus(null);
        attempts = 0;
        retryAt = 0;
      });
      stream.onerror = () => recover();
    };
    const recover = () => {
      if (!active || !source) return;
      closeStream(); // Native EventSource retry conceals 429 and Retry-After.
      scheduleRead(bookingStreamRetryDelay(attempts++, retryAt));
    };
    const readBooking = async () => {
      if (!active || terminal || document.hidden) return;
      controller?.abort();
      const read = new AbortController();
      controller = read;
      const result = await loadBooking({ signal: read.signal });
      if (!active || read.signal.aborted || !gate.sameScope(scope)) return;
      if (controller === read) controller = null;
      if (result?.ok) { retryAt = 0; startStream(); return; }
      if (!result) {
        if (!source) scheduleRead(bookingStreamRetryDelay(attempts++, retryAt));
        return;
      }
      const failure = result.error;
      if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) {
        terminal = true;
        closeStream();
        clearTimer();
        setLinkedQueue(null);
        return;
      }
      if (failure instanceof ApiError && failure.status === 429) retryAt = Math.max(retryAt, failure.retryAt || 0);
      scheduleRead(bookingStreamRetryDelay(attempts++, retryAt));
    };
    const onVisibility = () => {
      if (document.hidden) {
        clearTimer(); closeStream(); controller?.abort(); gate.invalidate();
      } else if (!terminal) scheduleRead(0);
    };
    document.addEventListener("visibilitychange", onVisibility);
    startStream();
    return () => {
      active = false;
      clearTimer(); closeStream(); controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [booking?.id, booking?.tenantId, booking?.locationId, booking?.tenantSlug, booking?.locationSlug, booking?.reference, gate, loadBooking, token]);

  useEffect(() => {
    const linkedBooking = bookingRef.current;
    if (!token || !linkedBooking?.linkedTicket || !linkedBooking.tenantSlug || !linkedBooking.locationSlug) {
      setLinkedQueue(null);
      return undefined;
    }
    const linkedScope = JSON.stringify([linkedBooking.id, linkedBooking.tenantSlug, linkedBooking.locationSlug, linkedBooking.linkedTicket.id, linkedBooking.linkedTicket.lookupCode]);
    const queuePath = `/public/tenant/${encodeURIComponent(linkedBooking.tenantSlug)}/location/${encodeURIComponent(linkedBooking.locationSlug)}`;
    const query = `?lookupCode=${encodeURIComponent(linkedBooking.linkedTicket.lookupCode)}`;
    let active = true;
    let terminal = false;
    let attempts = 0;
    let retryAt = 0;
    let timer: number | null = null;
    let controller: AbortController | null = null;
    let source: EventSource | null = null;
    let requestId = 0;
    const closeStream = () => { source?.close(); source = null; };
    const clearTimer = () => { if (timer !== null) { window.clearTimeout(timer); } timer = null; };
    const scheduleRead = (delay: number) => {
      clearTimer();
      if (!active || terminal || document.hidden) return;
      timer = window.setTimeout(() => { timer = null; void readQueue(); }, Math.max(delay, retryAt - Date.now(), 0));
    };
    const recover = () => {
      if (!active || !source) return;
      closeStream();
      requestId += 1;
      controller?.abort();
      scheduleRead(bookingStreamRetryDelay(attempts++, retryAt));
    };
    const startStream = () => {
      if (!active || terminal || document.hidden || source) return;
      const stream = new EventSource(`${runtimeApiBaseUrl()}${queuePath}/stream${query}`, { withCredentials: true });
      source = stream;
      stream.onmessage = (event) => {
        if (!active || source !== stream) return;
        try {
          const ticket = selectLinkedBookingFocusTicket(JSON.parse(event.data) as QueueSnapshot, linkedBooking);
          if (!ticket) { recover(); return; }
          requestId += 1;
          controller?.abort();
          setLinkedQueue({ scope: linkedScope, ticket });
          attempts = 0;
          retryAt = 0;
        } catch { recover(); }
      };
      stream.onerror = recover;
    };
    const readQueue = async () => {
      if (!active || terminal || document.hidden) return;
      controller?.abort();
      const read = new AbortController();
      controller = read;
      const currentRequest = ++requestId;
      try {
        const snapshot = await apiRequest<QueueSnapshot>(`${queuePath}/queue${query}`, { token, signal: read.signal });
        if (!active || currentRequest !== requestId || read.signal.aborted) return;
        const ticket = selectLinkedBookingFocusTicket(snapshot, linkedBooking);
        if (!ticket) throw new Error("Linked queue ticket could not be verified.");
        setLinkedQueue({ scope: linkedScope, ticket });
        retryAt = 0;
        startStream();
      } catch (error_) {
        if (!active || currentRequest !== requestId || read.signal.aborted) return;
        if (error_ instanceof ApiError && [401, 403, 404].includes(error_.status)) {
          terminal = true; closeStream(); clearTimer(); setLinkedQueue(null); return;
        }
        if (error_ instanceof ApiError && error_.status === 429) retryAt = Math.max(retryAt, error_.retryAt || 0);
        scheduleRead(bookingStreamRetryDelay(attempts++, retryAt));
      } finally { if (controller === read) controller = null; }
    };
    const onVisibility = () => {
      if (document.hidden) { clearTimer(); closeStream(); controller?.abort(); }
      else if (!terminal) scheduleRead(0);
    };
    setLinkedQueue(null);
    document.addEventListener("visibilitychange", onVisibility);
    startStream(); // Initial scoped event is a complete queue snapshot; no healthy GET is needed.
    return () => {
      active = false; requestId += 1;
      clearTimer(); closeStream(); controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [booking?.id, booking?.tenantSlug, booking?.locationSlug, booking?.linkedTicket?.id, booking?.linkedTicket?.lookupCode, token]);

  useEffect(() => {
    if (!booking?.tenantSlug) {
      setVendorTheme(null);
      setVendorProfile(null);
      return undefined;
    }

    const controller = new AbortController();
    const scope = gate.capture();
    let active = true;
    apiRequest<PublicVendorProfileResponse>(`/public/vendors/${booking.tenantSlug}`, { signal: controller.signal })
      .then((data) => {
        if (!active || !gate.sameScope(scope)) return;
        setVendorTheme(resolveVendorProfileMedia(data.vendor.publicBoardTheme?.theme, data.vendor.businessProfileTheme?.theme));
        setVendorProfile(data.vendor);
      })
      .catch((themeError) => {
        if (active && gate.sameScope(scope) && !controller.signal.aborted) {
          setVendorTheme(null);
          setVendorProfile(null);
          console.error(themeError);
        }
      });

    return () => { active = false; controller.abort(); };
  }, [booking?.tenantSlug, gate]);

  useEffect(() => {
    const intervalId = window.setInterval(() => setCurrentTime(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
  }, []);

  if (authLoading || loading) {
    if (renderLoading) return renderLoading();
    return <Card className="finazze-auth-card">Loading booking...</Card>;
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  async function handleCancel(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!token || !booking) {
      return;
    }

    const actionScope = gate.capture();
    setBusy(true);
    setError("");
    try {
      const data = await apiRequest<CancelCustomerBookingResponse, { reason?: string }>(
        `/account/bookings/${booking.id}`,
        {
          method: "DELETE",
          token,
          body: { reason }
        }
      );
      if (!isCurrent(actionScope)) return;
      if (data.booking.id !== booking.id || data.booking.tenantId !== booking.tenantId) throw new Error("Booking response does not match this page.");
      gate.invalidate();
      setBooking(current => mergeOwnedBookingSummary(current, data.booking));
      setReason("");
      setCancelModalOpen(false);
      notifications.show({
        color: "teal",
        title: "Booking cancelled",
        message: `${data.booking.reference} was cancelled.`
      });
    } catch (cancelError) {
      if (!isCurrent(actionScope)) return;
      showCustomerError(getErrorMessage(cancelError), "Could not cancel booking");
    } finally {
      if (isCurrent(actionScope)) setBusy(false);
    }
  }

  async function handleSubmitPaymentProof() {
    if (!token || !booking) {
      return;
    }

    const trimmedReference = paymentReference.trim();
    if (!trimmedReference) {
      showCustomerError("Payment reference is required.", "Payment reference needed");
      return;
    }

    if (!paymentProofFile) {
      showCustomerError("Payment proof image is required.", "Payment proof needed");
      return;
    }

    const actionScope = gate.capture();
    setProofBusy(true);
    setError("");
    try {
      const uploadData = await customerAccountApi.uploadBookingPaymentProof(token, booking.id, paymentProofFile);
      if (!isCurrent(actionScope)) return;

      const payload: SubmitBookingPaymentProofRequest = {
        paymentReference: trimmedReference,
        objectKey: uploadData.proof.objectKey,
        fileName: uploadData.proof.fileName,
        contentType: uploadData.proof.contentType,
        sizeBytes: uploadData.proof.sizeBytes
      };
      const data = await apiRequest<CustomerBookingResponse, SubmitBookingPaymentProofRequest>(
        `/account/bookings/${booking.id}/payment-proof`,
        {
          method: "POST",
          token,
          body: payload
        }
      );
      if (!isCurrent(actionScope)) return;
      if (data.booking.id !== booking.id || data.booking.tenantId !== booking.tenantId) throw new Error("Booking response does not match this page.");
      gate.invalidate();
      setBooking(current => mergeOwnedBookingSummary(current, data.booking));
      setPaymentReference("");
      setPaymentProofFile(null);
      notifications.show({
        color: "teal",
        title: "Payment proof submitted",
        message: `${data.booking.reference} is waiting for vendor verification.`
      });
    } catch (proofError) {
      if (!isCurrent(actionScope)) return;
      showCustomerError(getErrorMessage(proofError), "Could not submit payment proof");
    } finally {
      if (isCurrent(actionScope)) setProofBusy(false);
    }
  }

  async function handleViewPaymentProof() {
    if (!token || !booking?.paymentProof) {
      return;
    }

    const actionScope = gate.capture();
    setProofViewBusy(true);
    setError("");
    try {
      const data = await apiRequest<BookingPaymentProofAccessResponse>(
        `/account/bookings/${booking.id}/payment-proof`,
        { token }
      );
      if (!isCurrent(actionScope)) return;
      setProofAccessUrl(data.access.url);
      setProofModalOpen(true);
    } catch (viewError) {
      if (!isCurrent(actionScope)) return;
      showCustomerError(getErrorMessage(viewError), "Could not open payment proof");
    } finally {
      if (isCurrent(actionScope)) setProofViewBusy(false);
    }
  }

  if (!booking) {
    if (renderUnavailable) return renderUnavailable({error, status:responseStatus, backTo:"/account/bookings", onRetry:()=>void loadBooking({showLoading:true})});
    return (
      <ResourceErrorState
        backLabel="Back to booking list"
        backTo="/account/bookings"
        error={error}
        onRetry={() => void loadBooking({ showLoading: true })}
        resourceName="booking"
        status={responseStatus}
      />
    );
  }

  const groupFundedCampaign = booking.groupFundedCampaign;
  const isGroupFundedBooking = booking.bookingPaymentSource === "group_funded" || Boolean(booking.groupFundedBookingId || groupFundedCampaign);

  const cancellationAllowed = canCancel(booking.status, booking.checkedInAt, booking.linkedTicket);
  const proofSubmissionAllowed = canSubmitPaymentProof(
    booking.status,
    booking.checkedInAt,
    booking.linkedTicket,
    Boolean(booking.paymentProof),
    booking.serviceManualPaymentRequired && !isGroupFundedBooking
  );
  const paymentProofStatus =
    booking.paymentVerifiedAt
      ? { color: "teal" as const, label: "Payment verified" }
      : booking.paymentRejectedAt
        ? { color: "red" as const, label: "Payment rejected" }
        : { color: "yellow" as const, label: "Awaiting vendor verification" };
  const hasExpired = Boolean(booking.expiredAt);
  const manualPaymentDestination = booking.manualPaymentDestination;
  const linkedQueuePath = booking.linkedTicket
    ? buildJoinedQueuePathWithTicket(
      booking.tenantSlug,
      booking.linkedTicket.lookupCode,
      booking.locationSlug
    )
    : "";
  const linkedQueueScope = JSON.stringify([booking.id, booking.tenantSlug, booking.locationSlug, booking.linkedTicket?.id, booking.linkedTicket?.lookupCode]);
  const linkedQueueStatus = linkedQueue?.scope === linkedQueueScope ? customerTicketStatus(linkedQueue.ticket) : null;
  const fundingAdjustmentCents = Math.max(0, Number(groupFundedCampaign?.roundingAdjustmentCents || 0));
  const fundingTargetAmountCents = Number(groupFundedCampaign?.targetAmountCents || 0) + fundingAdjustmentCents;

  const bookingBundleItems = groupFundedCampaign?.bundleItems?.length
    ? groupFundedCampaign.bundleItems
    : booking.bundleItems?.length
      ? booking.bundleItems
      : [];
  const isV4Booking = booking.selectionContractVersion === 4 || Boolean(booking.resourceSelection);
  const bookingServiceItems = bookingBundleItems.length
    ? bookingBundleItems
    : [{
        serviceName: booking.serviceName,
        bookingQuantity: booking.bookingQuantity,
        scheduledStartAt: booking.scheduledStartAt,
        scheduledEndAt: booking.scheduledEndAt,
        serviceSlug: booking.serviceSlug,
        priceAmountCents: isV4Booking
          ? null
          : Number(booking.servicePriceAmountCents || 0) * Number(booking.bookingQuantity || 1),
        currency: booking.serviceCurrency
      }];
  const bookingServiceItemsWithImages = bookingServiceItems.map((item) => ({
    ...item,
    imageUrl: vendorProfile?.services.find((service) => service.slug === item.serviceSlug)?.imageUrl || ""
  }));
  const bookingServiceModeLabel = "Bundled services";
  const bookingStartTimestamp = Math.min(...bookingServiceItems.map((item) => toTimestamp(item.scheduledStartAt)).filter(Number.isFinite));
  const bookingEndTimestamp = Math.max(...bookingServiceItems.map((item) => toTimestamp(item.scheduledEndAt)).filter(Number.isFinite));
  const bookingStart = Number.isFinite(bookingStartTimestamp) ? new Date(bookingStartTimestamp) : booking.scheduledStartAt;
  const bookingEnd = Number.isFinite(bookingEndTimestamp) ? new Date(bookingEndTimestamp) : booking.scheduledEndAt;
  // Match the server arrival window even if bundle display schedules differ after rescheduling.
  const arrivalStartTimestamp = toTimestamp(booking.scheduledStartAt);
  const checkInWindowStartsAt = Number.isFinite(arrivalStartTimestamp) ? arrivalStartTimestamp - (15 * 60 * 1000) : Number.NaN;
  const checkInWindowEndsAt = Number.isFinite(arrivalStartTimestamp) ? arrivalStartTimestamp + (15 * 60 * 1000) : Number.NaN;
  const isBeforeCheckInWindow = Number.isFinite(checkInWindowStartsAt) && currentTime < checkInWindowStartsAt;
  const isInsideCheckInWindow = Number.isFinite(checkInWindowStartsAt) && currentTime >= checkInWindowStartsAt && currentTime <= checkInWindowEndsAt;
  const checkInAvailable = Boolean(booking.linkedTicket);
  const customerArrivalPaymentBlocked = booking.serviceManualPaymentRequired && booking.paymentStatus !== "paid" && !booking.paymentVerifiedAt;
  const customerArrivalAvailable = booking.customerSelfCheckInEnabled === true &&
    ["confirmed", "rescheduled"].includes(booking.status) && !hasExpired && !booking.checkedInAt &&
    !booking.linkedTicket && isInsideCheckInWindow && !customerArrivalPaymentBlocked;
  let checkInActionLabel = "Ask the vendor about check-in";
  if (booking.linkedTicket) {
    checkInActionLabel = "Open live queue status";
  } else if (!["confirmed", "rescheduled"].includes(booking.status) || hasExpired) {
    checkInActionLabel = "Check-in unavailable";
  } else if (isBeforeCheckInWindow) {
    checkInActionLabel = `Check-in available in ${formatCheckInCountdown(checkInWindowStartsAt - currentTime)}`;
  } else if (isInsideCheckInWindow) {
    checkInActionLabel = customerArrivalAvailable
      ? "I’ve arrived"
      : booking.customerSelfCheckInEnabled && customerArrivalPaymentBlocked
        ? "Waiting for payment verification"
        : "Waiting for vendor check-in";
  } else if (Number.isFinite(checkInWindowEndsAt) && currentTime > checkInWindowEndsAt) {
    checkInActionLabel = "Ask the vendor to reschedule";
  }
  const totalBookingHoursLabel = formatDurationLabel(bookingStart, bookingEnd);
  const bookingTotalFeeCents = groupFundedCampaign
    ? fundingTargetAmountCents
    : bookingServiceItems.reduce((total, item) => total + Number(item.priceAmountCents || 0), 0);
  const bookingTotalFeeDisplay = isV4Booking?"Amount confirmed by vendor":formatPaymentAmount(
    bookingTotalFeeCents,
    groupFundedCampaign?.currency || booking.serviceCurrency
  );
  const bookingTicketLabel = booking.reference;
  const bookingTicketStatus = hasExpired ? "expired" : booking.status;
  const primaryCheckInAction = checkInAvailable ? (
    <Button className="vendor-theme-button booking-detail-primary-action" component={Link} leftSection={<IconTicket size={18} />} size="lg" to={linkedQueuePath}>
      {checkInActionLabel}
    </Button>
  ) : (
    <Button
      className={customerArrivalAvailable ? "vendor-theme-button booking-detail-primary-action" : "booking-detail-primary-action"}
      disabled={!customerArrivalAvailable || busy || proofBusy}
      loading={arrivalBusy}
      leftSection={<IconTicket size={18} />}
      size="lg"
      variant="filled"
      onClick={() => void markArrival()}
    >
      {checkInActionLabel}
    </Button>
  );
  const themeStyle = buildVendorThemeStyle(vendorTheme);
  const themedMediaStyle = buildVendorThemeMediaStyle(vendorTheme);
  const submittedReview = ratingStatus?.rating;

  if(renderPresentation)return renderPresentation({booking,vendorProfile,vendorTheme,error,busy,proofBusy,arrivalBusy,proofViewBusy,cancellationAllowed,proofSubmissionAllowed,isGroupFundedBooking,linkedQueuePath,linkedQueueStatus,checkInActionLabel,customerArrivalAvailable,totalBookingHoursLabel,bookingTotalFeeDisplay,services:bookingServiceItemsWithImages,reason,setReason,cancelModalOpen,setCancelModalOpen,handleCancel,paymentReference,setPaymentReference,paymentProofFile,setPaymentProofFile,handleSubmitPaymentProof,proofModalOpen,setProofModalOpen,proofAccessUrl,handleViewPaymentProof,markArrival,refresh:()=>void loadBooking(),ratingStars,setRatingStars,ratingComment,setRatingComment,ratingStatus,submitVendorRating});

  return (
    <Stack className="vendor-profile-page" gap="xl" style={themeStyle}>
      <Container size="xl" w="100%">
        <Button className="ticket-page-back-button" component={Link} leftSection={<IconArrowLeft size={18} />} mb="md" to="/account/bookings" variant="subtle" w="fit-content">
          Back to booking list
        </Button>

          {hasExpired ? (
            <Alert color="orange" variant="light">
              {booking.expirationReason || "This pending booking expired before vendor confirmation or payment evidence submission."}
            </Alert>
          ) : null}

        {submittedReview ? (
          <Card mb="md" p="lg">
            <Stack gap="sm">
              <Title order={3}>Your submitted review</Title>
              <Group gap={4} role="img" aria-label={`${submittedReview.stars} out of 5 stars`}>
                {[1, 2, 3, 4, 5].map(star => <IconStar key={star} size={18} color={star <= submittedReview.stars ? "#ffd000" : "#d3d3d3"} fill={star <= submittedReview.stars ? "#ffd000" : "none"} aria-hidden="true" />)}
              </Group>
              {submittedReview.comment ? <Text>{submittedReview.comment}</Text> : null}
              {submittedReview.vendor_reply ? <Text><strong>Vendor reply:</strong> {submittedReview.vendor_reply}</Text> : null}
            </Stack>
          </Card>
        ) : null}
        {!submittedReview && ratingStatus?.eligible ? (
          <Card mb="md" p="lg">
            <Stack gap="sm"><Group justify="space-between"><Title order={3}>Rate this vendor</Title>{ratingStars ? <Group gap={6}><IconStar color="#ffd000" fill="#ffd000" size={22}/><Text fw={900}>{ratingStars}.0</Text></Group> : null}</Group><FiveStarRatingInput value={ratingStars} onChange={setRatingStars}/><Textarea label="Optional public comment" maxLength={500} value={ratingComment} onChange={(event) => setRatingComment(event.currentTarget.value)}/><Button disabled={!ratingStars} loading={busy} onClick={submitVendorRating} w="fit-content">Submit rating</Button></Stack>
          </Card>
        ) : null}

        <Paper className="vendor-hero-shell ticket-page-hero booking-detail-page-hero" p={{ base: "lg", md: "xl" }}>
          <SimpleGrid cols={{ base: 1, lg: 2 }} spacing={{ base: "xl", lg: 48 }}>
            <Stack className="booking-detail-info-panel" gap="lg" justify="flex-start">
              <div>
                <Title className="vendor-hero-title ticket-page-title" order={1}>
                  {booking.reference}
                </Title>
                <Group gap="sm" wrap="wrap">
                  <Badge className="vendor-theme-badge vendor-theme-badge-primary" size="lg" variant="light">
                    BOOKING DETAIL
                  </Badge>
                  {isGroupFundedBooking ? (
                    <Badge className="vendor-theme-badge vendor-theme-badge-secondary" size="lg" variant="light">
                      GROUP-FUNDED
                    </Badge>
                  ) : null}
                  <Badge color={getBookingBadgeColor(hasExpired ? "canceled" : booking.status)} size="lg" variant="light">
                    {(hasExpired ? "expired" : booking.status).toUpperCase()}
                  </Badge>
                </Group>
              </div>

              <Paper className="booking-detail-services-card" p="md">
                <Stack gap="sm">
                  {booking.resourceSelection?<Stack gap="xs">{booking.resourceSelection.warning?<Alert color="yellow">{booking.resourceSelection.warning}</Alert>:null}{booking.resourceSelection.services.map((service,index)=><div key={index}><Text fw={600}>{service.name}</Text>{service.resources.map((resource,i)=><Text key={i} size="sm">{resource.name} · {resource.quantity} × {resource.durationMinutes} minutes{resource.extras.map(extra=>` · ${extra.name}: ${extra.quantity} × ${extra.durationMinutes} minutes`).join('')}</Text>)}</div>)}</Stack>:null}
                  <Text className="finazze-section-label">{bookingServiceModeLabel}</Text>
                  {bookingServiceItemsWithImages.map((item, index) => (
                    <Paper className="group-funded-bundle-item" key={`${item.serviceName}-${index}`} p="sm">
                      <Group align="center" gap="sm" wrap="nowrap">
                        {item.imageUrl ? (
                          <button
                            aria-label={`Preview ${item.serviceName} image`}
                            className="group-funded-bundle-thumbnail"
                            onClick={() => setServiceImagePreview({ name: item.serviceName, imageUrl: item.imageUrl })}
                            type="button"
                          >
                            <img alt="" src={item.imageUrl} />
                            <span aria-hidden="true"><IconEye size={16} /></span>
                          </button>
                        ) : null}
                        <Stack gap={2} style={{ flex: 1, minWidth: 0 }}>
                          <Group justify="space-between" gap="sm" wrap="nowrap">
                            <Text fw={800}>{item.serviceName}</Text>
                            <Badge variant="light">x{item.bookingQuantity}</Badge>
                          </Group>
                          <Text c="dimmed" size="sm">
                            {formatBookingScheduleTimeRange(item.scheduledStartAt, item.scheduledEndAt)} · {item.priceAmountCents === null ? "Vendor will confirm the price" : formatPaymentAmount(item.priceAmountCents, item.currency)}
                          </Text>
                        </Stack>
                      </Group>
                    </Paper>
                  ))}
                </Stack>
              </Paper>

              {booking.status === "confirmed" || booking.status === "rescheduled" ? (
                <Alert className="booking-detail-checkin-notice" color="blue" icon={<IconAlertCircle size={18} />} variant="light">
                  {booking.customerSelfCheckInEnabled
                    ? "When you are at the branch, tap I’ve arrived during the check-in window to get your queue ticket. Your booked time is the earliest the vendor can call it."
                    : "Arrive near your scheduled time and ask staff to check you in. Your booked time is the earliest the vendor can call your queue ticket."}
                </Alert>
              ) : null}

              <Stack className="booking-detail-meta" gap="sm">
                <Group gap={8} wrap="wrap">
                  <IconBuildingStore className="booking-detail-meta-icon" size={18} />
                  <Text component={Link} fw={700} to={`/vendors/${booking.tenantSlug}?location=${encodeURIComponent(booking.locationSlug)}`} td="underline">
                    {booking.tenantName}
                  </Text>
                  <Text c="dimmed">•</Text>
                  <Text>{booking.locationName}</Text>
                </Group>
                <Group gap={8} wrap="wrap">
                  <IconCalendar className="booking-detail-meta-icon" size={18} />
                  <Text>{formatBookingScheduleDate(bookingStart)} · {formatDisplayTime(bookingStart).toLowerCase()} - {formatDisplayTime(bookingEnd).toLowerCase()} · {totalBookingHoursLabel}</Text>
                </Group>
                <Group gap={8} wrap="nowrap">
                  <IconReceipt className="booking-detail-meta-icon" size={18} />
                  <Text>Total fee <Text component="span" fw={800}>{bookingTotalFeeDisplay}</Text></Text>
                </Group>
              </Stack>

            </Stack>

            <Paper className="booking-detail-visual-card" style={themedMediaStyle}>
              {vendorTheme?.logoUrl ? (
                <div className="booking-detail-logo-frame">
                  <img alt={`${booking.tenantName} logo`} src={vendorTheme.logoUrl} />
                </div>
              ) : (
                <div className="booking-detail-logo-frame booking-detail-logo-placeholder">
                  <IconReceipt size={56} stroke={1.5} />
                </div>
              )}

              <div className="booking-detail-visual-content">
                <Stack align="center" gap={6}>
                  <Title className="booking-detail-ticket-number" order={2}>{bookingTicketLabel}</Title>
                  <Group gap="xs" justify="center" wrap="wrap">
                    <Badge color={getBookingBadgeColor(hasExpired ? "canceled" : booking.status)} size="lg" variant="light">
                      {bookingTicketStatus.toUpperCase()}
                    </Badge>

                  </Group>
                </Stack>
                <SimpleGrid cols={{ base: 1, sm: 3 }} mt="lg" spacing="sm">
                  <div className="booking-detail-visual-tile">
                    <Text size="xs">Bundled services</Text>
                    <Text><strong>{totalBookingHoursLabel}</strong> · {bookingServiceItems.length} service{bookingServiceItems.length === 1 ? "" : "s"}</Text>
                    <Text size="sm">Total fee <strong>{bookingTotalFeeDisplay}</strong></Text>
                  </div>
                  <div className="booking-detail-visual-tile">
                    <Text size="xs">Booking schedule</Text>
                    <Text fw={800}>{formatBookingScheduleDate(bookingStart)}</Text>
                    <Text size="sm">{formatDisplayTime(bookingStart)} - {formatDisplayTime(bookingEnd)}</Text>
                  </div>
                  <div className="booking-detail-visual-tile">
                    <Text size="xs">Customer</Text>
                    <Text fw={800}>{user.displayName || user.name}</Text>
                    <Text size="sm">{formatPhilippineMobileNumber(user.phone)}</Text>
                  </div>
                </SimpleGrid>
                <Stack className="booking-detail-visual-action" gap="sm">
                  {primaryCheckInAction}

                  <Button
                    className="booking-detail-cancel-action"
                    color="red"
                    disabled={!cancellationAllowed}
                    leftSection={<IconX size={16} />}
                    onClick={() => setCancelModalOpen(true)}
                    size="lg"
                    variant="subtle"
                  >
                    Cancel booking
                  </Button>
                </Stack>
              </div>
            </Paper>
          </SimpleGrid>
        </Paper>

        <Card className="finazze-auth-card customer-account-card booking-detail-section-card" mt="xl" p="xl">
          <Stack gap="md">

          {!isGroupFundedBooking ? <div className="customer-booking-payment-section">
            <Stack gap="md">
              <div>
                <Text className="finazze-section-label">YOUR PAYMENT</Text>
                <Title order={2}>Payment proof</Title>
              </div>
              {booking.paymentProof ? (
                <Stack className="customer-booking-payment-summary" gap="sm">
                  <>
                    <Group align="flex-start" gap="sm" wrap="nowrap">
                      <ThemeIcon color={paymentProofStatus.color} radius="xl" size={48} variant="filled">
                        <IconCircleCheck size={24} />
                      </ThemeIcon>
                      <Stack gap={2} style={{ flex: 1 }}>
                        <Text fw={800}>{paymentProofStatus.label}</Text>
                        <Text c="dimmed" size="sm">Your payment proof is private and available only to you and authorized vendor users.</Text>
                      </Stack>
                    </Group>
                    <Badge color={paymentProofStatus.color} variant="light" w="fit-content">
                      {paymentProofStatus.label}
                    </Badge>
                    <Stack gap={2}>
                      <Text c="dimmed" size="xs">Payment reference</Text>
                      <Text fw={700}>{booking.paymentReference || "Not provided"}</Text>
                    </Stack>
                    <Stack gap={2}>
                      <Text c="dimmed" size="xs">Uploaded proof</Text>
                      <Text fw={700}>{booking.paymentProof.fileName}</Text>
                    </Stack>
                    <Button
                      leftSection={<IconEye size={16} />}
                      loading={proofViewBusy}
                      onClick={handleViewPaymentProof}
                      size="lg"
                      className="customer-booking-payment-view-button"
                      variant="light"
                      w="100%"
                    >
                      View payment proof
                    </Button>
                  </>
                </Stack>
              ) : (
                <Stack gap="sm">
                  <Alert color="blue" variant="light">Submit your vendor payment receipt once the transfer is complete.</Alert>
                  <Button
                    disabled={!proofSubmissionAllowed}
                    leftSection={<IconUpload size={16} />}
                    onClick={() => document.getElementById("payment-proof-section")?.scrollIntoView({ behavior: "smooth", block: "start" })}
                    size="lg"
                    variant="light"
                    w="100%"
                  >
                    Submit payment proof
                  </Button>
                </Stack>
              )}
            </Stack>
          </div> : null}

          {booking.linkedTicket ? (
            <Card withBorder radius="md" p="md">
              <Group justify="space-between" align="center">
                <Stack gap={2}>
                  <Text fw={700}>Linked queue ticket</Text>
                  <Text c="dimmed">{booking.linkedTicket.ticketNumber}</Text>
                </Stack>
                <Button
                  component={Link}
                  leftSection={<IconTicket size={16} />}
                  to={linkedQueuePath}
                  variant="light"
                >
                  Open live queue status
                </Button>
              </Group>
            </Card>
          ) : null}
        </Stack>
      </Card>

      {!isGroupFundedBooking && !booking.paymentProof && proofSubmissionAllowed ? (
        <Card className="finazze-auth-card customer-account-card" id="payment-proof-section" p="xl">
        <Stack gap="md">
          <div>
            <Text className="finazze-section-label">YOUR PAYMENT</Text>
            <Title order={2}>Submit manual payment evidence</Title>
          </div>

          <SimpleGrid cols={{ base: 1, md: 2 }} spacing="xl" verticalSpacing="lg">
              <Card withBorder radius="md" p="md">
                {manualPaymentDestination ? (
                  <Stack gap="md">
                    {manualPaymentDestination.methodLabel === "Bank Transfer" ? (
                      <Stack align="center" gap="sm" justify="center" mih={220}>
                        <ThemeIcon color="blue" radius="xl" size={84} variant="light"><IconBuildingBank size={44} /></ThemeIcon>
                        <Text fw={700}>Bank transfer</Text>
                      </Stack>
                    ) : <Image alt={`${manualPaymentDestination.methodLabel} payment QR`} fit="contain" mah={320} radius="sm" src={manualPaymentDestination.qrImageUrl} w="100%" />}
                    <Stack gap={4}>
                      <Badge color="yellow" variant="light" w="fit-content">{manualPaymentDestination.methodLabel === "Bank Transfer" ? "Vendor bank details" : "Vendor payment QR"}</Badge>
                      <Text fw={700}>Pay vendor through {manualPaymentDestination.methodLabel}</Text>
                      {manualPaymentDestination.bankName ? <Text c="dimmed" size="sm">{manualPaymentDestination.bankName}</Text> : null}
                      <Text c="dimmed" size="sm">{manualPaymentDestination.accountDisplayName}</Text>
                      {manualPaymentDestination.accountIdentifierDisplay ? (
                        <Text c="dimmed" size="sm">{manualPaymentDestination.accountIdentifierDisplay}</Text>
                      ) : null}
                      <Text fw={700} mt="xs">
                        {manualPaymentDestination.amountCents === null ? 'Amount confirmed by the vendor. Please confirm the amount before paying.' : `Total payable: ${formatPaymentAmount(manualPaymentDestination.amountCents, manualPaymentDestination.currency)}`}
                      </Text>
                      <Text c="dimmed" size="sm">
                        {manualPaymentDestination.unitPriceDisplay} x {booking.bookingQuantity}
                      </Text>
                    </Stack>
                  </Stack>
                ) : (
                  <Alert color="yellow" variant="light">
                    The vendor payment QR is not available for this booking yet. Contact the vendor before sending payment.
                  </Alert>
                )}
              </Card>

              <Stack gap="sm">
                <Alert color="blue" variant="light">
                  Upload a screenshot or photo of your vendor payment receipt. The proof stays private and is only available to you and authorized vendor users.
                </Alert>
                <TextInput
                  label="Payment reference"
                  onChange={(event) => setPaymentReference(event.currentTarget.value)}
                  placeholder="Reference number from your bank or wallet"
                  value={paymentReference}
                />
                <FileInput
                  accept="image/jpeg,image/png,image/webp"
                  clearable
                  label="Proof image"
                  leftSection={<IconUpload size={16} />}
                  onChange={setPaymentProofFile}
                  placeholder="Choose JPEG, PNG, or WebP"
                  value={paymentProofFile}
                />
                <Button
                  className="customer-primary-action"
                  disabled={!paymentReference.trim() || !paymentProofFile}
                  loading={proofBusy}
                  onClick={handleSubmitPaymentProof}
                  size="lg"
                >
                  Submit payment proof
                </Button>
              </Stack>
            </SimpleGrid>
        </Stack>
        </Card>
      ) : null}

      <Modal
        centered
        className="customer-modal"
        transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
        onClose={() => setServiceImagePreview(null)}
        opened={Boolean(serviceImagePreview)}
        radius="lg"
        size="xl"
        title={serviceImagePreview?.name || "Service image"}
      >
        {serviceImagePreview ? <div className="service-image-preview-shell"><img alt={serviceImagePreview.name} src={serviceImagePreview.imageUrl} /></div> : null}
      </Modal>

      <Modal
        centered
        className="customer-modal payment-proof-modal"
        transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
        onClose={() => setProofModalOpen(false)}
        opened={proofModalOpen}
        size="lg"
        title={
          <Stack className="getprio-modal-title" gap={2}>
            <Text className="getprio-modal-eyebrow">PAYMENT EVIDENCE</Text>
            <Text className="getprio-modal-heading">Payment proof</Text>
          </Stack>
        }
      >
        {booking.paymentProof ? (
          <div className="payment-proof-modal-shell">
          <ScrollArea
            className="payment-proof-modal-main"
            scrollbars="y"
            scrollbarSize={8}
            styles={{ root: { flex: 1, minHeight: 0 }, viewport: { height: "100%" } }}
            type="hover"
          >
          <Stack gap="md">
            <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
              <Paper withBorder radius="md" p="md">
                <Text className="finazze-section-label">File</Text>
                <Text fw={700}>{booking.paymentProof.fileName}</Text>
                <Text c="dimmed" size="sm">{formatBytes(booking.paymentProof.sizeBytes)}</Text>
                <Text c="dimmed" size="sm">
                  {booking.paymentProof.uploadedAt ? formatDateTime(booking.paymentProof.uploadedAt) : "Upload time unavailable"}
                </Text>
              </Paper>
              <Paper withBorder radius="md" p="md">
                <Text className="finazze-section-label">Status</Text>
                <Badge color={paymentProofStatus.color} variant="light" w="fit-content">
                  {paymentProofStatus.label}
                </Badge>
                <Text c="dimmed" mt="xs" size="sm">
                  Reference: {booking.paymentReference || "No reference"}
                </Text>
              </Paper>
            </SimpleGrid>
            {booking.paymentRejectedAt && booking.paymentRejectionReason ? (
              <Alert color="red" variant="light">
                {booking.paymentRejectionReason}
              </Alert>
            ) : null}
            {proofAccessUrl ? (
              <Image alt="Uploaded payment proof" fit="contain" mah={520} radius="md" src={proofAccessUrl} />
            ) : (
              <Alert color="gray" variant="light">Open the proof again to refresh the private image link.</Alert>
            )}
          </Stack>
          </ScrollArea>
          {proofAccessUrl ? (
            <Group className="customer-modal-actions payment-proof-modal-actions" justify="flex-end">
              <Button
                component="a"
                href={proofAccessUrl}
                leftSection={<IconExternalLink size={16} />}
                rel="noopener noreferrer"
                size="lg"
                target="_blank"
                variant="light"
              >
                Open image in new tab
              </Button>
            </Group>
          ) : null}
          </div>
        ) : (
          <Alert color="gray" variant="light">No payment proof has been uploaded for this booking.</Alert>
        )}
      </Modal>

      <Modal
        centered
        className="customer-modal"
        transitionProps={{ transition: "slide-up", duration: 240, timingFunction: "ease-out" }}
        onClose={() => setCancelModalOpen(false)}
        opened={cancelModalOpen}
        size="md"
        title="Cancel booking"
      >
        <form onSubmit={handleCancel}>
          <Stack gap="md">
            <Alert color="red" variant="light">
              This will cancel the booking immediately. You will need to make a new booking if you still want the service.
            </Alert>
            <Textarea
              label="Cancellation reason"
              minRows={4}
              onChange={(event) => setReason(event.currentTarget.value)}
              placeholder="Tell the vendor why you are cancelling"
              value={reason}
            />
            <Group className="customer-modal-actions" justify="flex-end">
              <Button color="red" loading={busy} size="lg" type="submit">
                Cancel booking
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>
      </Container>
    </Stack>
  );
}

import BookingSelectionEditorV4, { findBookingNamedMemberConflict, type BookingSelectionPresentationModel } from "../components/BookingSelectionEditorV4";
import type {BookingCatalogV4,BookingCatalogServiceV4,BookingResourceLeafV4,BookingResourcePriceQuoteV4,BookingServiceSelectionV4} from "@shared/bookingSelectionV4";
import {ApiError} from "../api/client";
import { OtpInputField } from "../components/OtpInputField";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Accordion,
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Divider,
  FileInput,
  Group,
  Image,
  Select,
  SegmentedControl,
  SimpleGrid,
  Slider,
  Stepper,
  Stack,
  Text,
  Textarea,
  TextInput,
  ThemeIcon,
  Title
} from "@mantine/core";
import { Carousel } from "@mantine/carousel";
import { DatePickerInput } from "@mantine/dates";
import { useMediaQuery } from "@mantine/hooks";
import { IconAlertTriangle, IconArrowLeft, IconBuildingBank, IconCalendar, IconMapPin, IconUpload } from "@tabler/icons-react";
import { addDays, format } from "date-fns";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";

import type {
  BookingOtpResponse,
  BookingSlotsResponse,
  BookingSlotSummary,
  CreateCustomerBookingRequest,

  CustomerBookingDetailResponse,
  CustomerBookingResponse,
  PublicVendorProfile,
  PublicVendorProfileResponse,
  PublicVendorService,
  SubmitBookingPaymentProofRequest,
  VerifyBookingOtpRequest,
  VerifyBookingOtpResponse
} from "@shared";
import { apiRequest } from "../api/client";
import { customerAccountApi } from "../api/customerAccount";
import { useAuth } from "../context/AuthContext";
import PhilippineMobileInput from "../components/PhilippineMobileInput";
import {
  formatBookingScheduleDate,
  formatBookingScheduleTimeRange,
  formatDateInputValue,
  toTimestamp
} from "../utils/dates";
import { durationUnitBounds, clampDurationUnits, sharedDurationUnitBounds, bundleDurationUnitBounds } from "../utils/durationUnits";
import { getErrorMessage } from "../utils/errors";
import { showCustomerError, showCustomerSuccess } from "../utils/customerNotifications";

function getDefaultBookingDate() {
  return formatDateInputValue(addDays(new Date(), 1));
}

const CATALOG_RECONCILE_MS = 5 * 60_000;
const SLOT_RECONCILE_MS = 60_000;
const RETRY_CAP_MS = 60_000;

export function nextBookingRefreshDelay(errorCount: number, retryAt = 0, now = Date.now()) {
  return Math.max(Math.min(2_000 * 2 ** Math.min(errorCount - 1, 5), RETRY_CAP_MS), retryAt - now, 0);
}

export function nextBookingVisibilityDelay(dueAt: number, retryAt: number, now = Date.now()) {
  return Math.max(dueAt - now, retryAt - now, 0);
}

function createVisibleBookingRefreshTimer(refresh:()=>void,retryAt:()=>number,isActive:()=>boolean) {
  let timer:number|undefined;
  let dueAt=Date.now();
  const arm=()=>{
    window.clearTimeout(timer);
    if(isActive()&&document.visibilityState==="visible")timer=window.setTimeout(refresh,nextBookingVisibilityDelay(dueAt,retryAt()));
  };
  return {
    schedule(delay:number){dueAt=Date.now()+delay;arm();},
    pause(){window.clearTimeout(timer);},
    resume:arm,
    dueNow(){dueAt=Date.now();},
    stop(){window.clearTimeout(timer);},
  };
}

export function availableBookingSlots(slots: BookingSlotSummary[], now: number) {
  return slots.filter(slot => toTimestamp(slot.startAt) > now);
}

export function sameBookingCatalog(current: BookingCatalogV4 | null, next: BookingCatalogV4) {
  return current?.catalogVersion===next.catalogVersion&&JSON.stringify(current)===JSON.stringify(next);
}

export function shouldUseResourceBooking(
  catalog: BookingCatalogV4 | null,
  serviceSlug: string,
  scopeKey: string,
  explicitChoice: {scopeKey:string;resources:boolean}|null,
  resourceOnly: boolean,
) {
  if(!catalog?.enabled||!catalog.resourceServiceIds?.length)return false;
  if(resourceOnly)return true;
  return explicitChoice?.scopeKey===scopeKey?explicitChoice.resources:getDefaultResourceBookingForLink(catalog,serviceSlug);
}

type ResourceBookingQuoteState =
  | { status: "idle"; key: "" }
  | { status: "loading"; key: string }
  | { status: "error"; key: string; message: string; code?: string }
  | { status: "ready"; key: string; quote: BookingResourcePriceQuoteV4 };
type ResourceBookingQuoteStatus = "idle" | "loading" | "ready" | "error" | "conflict";

export function getResourceBookingQuoteStatus(conflict: boolean, requestKey: string, resourceQuoteState: ResourceBookingQuoteState): ResourceBookingQuoteStatus {
  if (conflict) return "conflict";
  if (!requestKey) return "idle";
  if (resourceQuoteState.key !== requestKey) return "loading";
  if (resourceQuoteState.status === "error" && resourceQuoteState.code === "NAMED_RESOURCE_DUPLICATE") return "conflict";
  return resourceQuoteState.status;
}

export function getResourceBookingQuoteError(conflictMessage: string, status: ResourceBookingQuoteStatus, resourceQuoteState: ResourceBookingQuoteState, requestKey: string, executionMode: "parallel" | "sequential"): string {
  if (conflictMessage) return conflictMessage;
  if (status === "conflict" && resourceQuoteState.status === "error" && resourceQuoteState.code === "NAMED_RESOURCE_DUPLICATE") {
    return executionMode === "parallel"
      ? "A staff member, room, or piece of equipment is selected more than once for services that start together. Choose different options or schedule the services back-to-back."
      : "A staff member, room, or piece of equipment is selected more than once within the same service. Choose a different option.";
  }
  if (status === "error" && resourceQuoteState.status === "error" && resourceQuoteState.key === requestKey) return resourceQuoteState.message;
  return "";
}

export function getResourceScheduleSegments(catalog: BookingCatalogV4, service: BookingCatalogServiceV4, resource: BookingResourceLeafV4, stageStart: number): Array<{label:string;startsAt:string;endsAt:string}> {
  const end = stageStart + service.duration.baseMinutes * resource.durationCount * 60000;
  const member = service.resources.find(item => item.id === resource.resourceMemberId);
  const parent = {label: `${service.name} · ${member?.name || service.name}`, startsAt: new Date(stageStart).toISOString(), endsAt: new Date(end).toISOString()};
  const extras = resource.extras.flatMap(extra => {
    const extraService = catalog.services.find(item => item.id === extra.serviceId);
    if (!extraService) return [];
    const extraEnd = new Date(stageStart + extraService.duration.baseMinutes * extra.durationCount * 60000).toISOString();
    const ids = extra.resourceMemberIds?.length ? extra.resourceMemberIds : [null];
    return ids.map(id => ({
      label: `${extraService.name} · ${extraService.resources.find(item => item.id === id)?.name || extraService.name}`,
      startsAt: new Date(stageStart).toISOString(),
      endsAt: extraEnd,
    }));
  });
  return [parent, ...extras];
}

export function createResourceBookingQuoteKey({tenantSlug,locationSlug,catalogVersion,serviceSelections,executionMode}:{tenantSlug:string;locationSlug:string;catalogVersion:string;serviceSelections:BookingServiceSelectionV4[];executionMode:"parallel"|"sequential"}):string {
  return JSON.stringify([tenantSlug,locationSlug,catalogVersion,executionMode,serviceSelections]);
}

export function getBookingNamedMemberConflictMessage(
  conflict:ReturnType<typeof findBookingNamedMemberConflict>,
):string {
  if(!conflict)return "";
  return conflict.sameService
    ? `${conflict.memberName} is selected more than once for ${conflict.serviceName}. Choose a different staff member, room, or piece of equipment.`
    : `${conflict.memberName} is selected for both ${conflict.serviceName} and ${conflict.otherServiceName} at the same time. Choose a different option or schedule the services back-to-back.`;
}

export function getResourceBookingStageDurations(
  catalog:BookingCatalogV4|null,
  selections:BookingServiceSelectionV4[],
):number[] {
  return selections.map(root => {
    const service=catalog?.services.find(item=>item.id===root.serviceId);
    if(!service)return 0;
    return Math.max(0,...root.resources.flatMap(resource => [
      service.duration.baseMinutes * resource.durationCount,
      ...resource.extras.map(extra => {
        const extraService=catalog?.services.find(item=>item.id===extra.serviceId);
        return (extraService?.duration.baseMinutes||0) * extra.durationCount;
      }),
    ]));
  });
}

export function getResourceBookingVisitDurationMinutes(stageDurations:number[],executionMode:"parallel"|"sequential"):number {
  return executionMode==="sequential"
    ? stageDurations.reduce((total,duration)=>total+duration,0)
    : Math.max(0,...stageDurations);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidResourceBookingPriceQuote(value: unknown, catalogVersion: string, serviceIds: string[]): value is BookingResourcePriceQuoteV4 {
  if (!isRecord(value) || value.contractVersion !== 4 || value.catalogVersion !== catalogVersion
    || typeof value.currency !== "string" || !value.currency.trim()
    || typeof value.totalCents !== "number" || !Number.isSafeInteger(value.totalCents) || value.totalCents < 0
    || !Array.isArray(value.lines) || value.lines.length !== serviceIds.length) return false;
  try {
    new Intl.NumberFormat("en-PH", { style: "currency", currency: value.currency });
  } catch {
    return false;
  }
  const requested = new Set(serviceIds);
  if (requested.size !== serviceIds.length) return false;
  const received = new Set<string>();
  let total = 0;
  for (const line of value.lines) {
    if (!isRecord(line) || typeof line.serviceId !== "string" || !requested.has(line.serviceId) || received.has(line.serviceId)
      || !["flat_per_booking", "per_selected_resource_duration_unit"].includes(String(line.pricingBasis))
      || typeof line.unitPriceAmountCents !== "number" || !Number.isSafeInteger(line.unitPriceAmountCents) || line.unitPriceAmountCents < 0
      || typeof line.amountCents !== "number" || !Number.isSafeInteger(line.amountCents) || line.amountCents < 0
      || !Array.isArray(line.resources)) return false;
    received.add(line.serviceId);
    total += line.amountCents;
    for (const resource of line.resources) {
      if (!isRecord(resource) || typeof resource.amountCents !== "number" || !Number.isSafeInteger(resource.amountCents) || resource.amountCents < 0
        || !Array.isArray(resource.extras) || resource.extras.some(extra => !isRecord(extra) || typeof extra.amountCents !== "number" || !Number.isSafeInteger(extra.amountCents) || extra.amountCents < 0)) return false;
    }
  }
  return received.size === requested.size && Number.isSafeInteger(total) && total === value.totalCents;
}

export function isCompleteCustomerBookingSelection(
  catalog: BookingCatalogV4 | null,
  selections: BookingServiceSelectionV4[],
): boolean {
  if (!catalog?.enabled || !selections.length) return false;
  return selections.every((root) => {
    const service = catalog.services.find((item) => item.id === root.serviceId);
    if (!service?.resourceReady || !root.resources.length) return false;
    return root.resources.every((selection) => {
      if (!Array.isArray(selection.extras)) return false;
      if (service.assignment === "named" &&
          (!selection.resourceMemberId || !service.resources.some((member) => member.enabled && member.id === selection.resourceMemberId))) return false;
      return service.extras.filter((extra) => extra.required).every((required) => {
        const selected = selection.extras.find((extra) => extra.serviceId === required.serviceId);
        if (!selected) return false;
        const extraService = catalog.services.find((item) => item.id === required.serviceId);
        if (!extraService?.resourceReady) return false;
        if (extraService.assignment !== "named") return true;
        const selectedMemberIds = selected.resourceMemberIds || [];
        return selectedMemberIds.length === selected.quantity &&
          new Set(selectedMemberIds).size === selectedMemberIds.length &&
          selectedMemberIds.every((id) => extraService.resources.some((member) => member.enabled && member.id === id));
      });
    });
  });
}

export function isIncompleteSelectionResponse(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === "INVALID_SELECTION_PLAN" &&
    typeof candidate.message === "string" &&
    candidate.message === "Each service needs a valid selection identity and resource selections.";
}
export function isNamedMemberDuplicateResponse(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "NAMED_RESOURCE_DUPLICATE");
}

export function canRequestCustomerBookingSlots(
  resourceMode: boolean,
  catalog: BookingCatalogV4 | null,
  selections: BookingServiceSelectionV4[],
  executionMode: "parallel" | "sequential" = "parallel",
): boolean {
  return !resourceMode || (isCompleteCustomerBookingSelection(catalog, selections) && !findBookingNamedMemberConflict(catalog, selections, executionMode));
}

export function getCustomerBookingFlowAvailability(
  catalog: BookingCatalogV4 | null,
  services: ReadonlyArray<{ slug: string }>,
) {
  const hasResourceServices = Boolean(catalog?.enabled && catalog.resourceServiceIds?.length);
  const ordinaryServices = services.filter((service) =>
    !catalog?.enabled || !catalog.resourceServiceSlugs?.includes(service.slug),
  );
  return {
    showTabs: hasResourceServices && ordinaryServices.length > 0,
    resourceOnly: hasResourceServices && ordinaryServices.length === 0,
  };
}

export function getDefaultResourceBookingForLink(resourceCatalog: BookingCatalogV4 | null, serviceSlug: string): boolean {
  if (!resourceCatalog?.enabled || !resourceCatalog.resourceServiceIds?.length) return false;
  return serviceSlug ? Boolean(resourceCatalog?.resourceServiceSlugs?.includes(serviceSlug)) : true;
}

function getBookingQuantityLabel(service: PublicVendorProfile["services"][number]) {
  return service.bookingQuantityLabel || "Units";
}

function formatBookingQuantityValue(quantity: number, unitLabel: string) {
  const normalizedLabel = unitLabel.trim().toLowerCase();
  const singularLabel = quantity === 1 && normalizedLabel.endsWith("s")
    ? normalizedLabel.slice(0, -1)
    : normalizedLabel;
  return `${quantity} ${singularLabel}`;
}

function getServiceLineAmountCents(service: PublicVendorProfile["services"][number], bookingQuantity = 1) {
  return service.priceAmountCents * bookingQuantity;
}

function formatDuration(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours && remainder) {
    return `${hours} hr ${remainder} min`;
  }
  if (hours) {
    return `${hours} hr`;
  }
  return `${minutes} min`;
}

function formatPaymentAmount(amountCents: number, currency: string) {
  return new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency,
    minimumFractionDigits: 2
  }).format(amountCents / 100);
}


function getPendingStorageKey(tenantSlug: string) {
  return `getprio:booking:${tenantSlug}:pending`;
}

function getBookingFlowStep(
  booking: CustomerBookingResponse["booking"] | null,
  otp: BookingOtpResponse | null,
  requiresPaymentProof: boolean,
  vendorDecisionReached: boolean
) {
  if (booking) {
    if (vendorDecisionReached) {
      return requiresPaymentProof ? 4 : 3;
    }
    if (requiresPaymentProof && !booking.paymentProof) {
      return 2;
    }
    return requiresPaymentProof ? 3 : 2;
  }

  if (otp) {
    return 1;
  }

  return 0;
}

function getVendorDecision(booking: CustomerBookingResponse["booking"] | null) {
  if (!booking) {
    return null;
  }

  if (booking.status === "confirmed" || booking.status === "rescheduled") {
    return {
      status: "success" as const,
      color: "teal" as const,
      title: "Congratulations, your booking is now confirmed",
      message: "Booking completed: the vendor has validated your booking request."
    };
  }

  if (booking.status === "canceled" || booking.paymentRejectedAt || booking.expiredAt) {
    const reason = booking.paymentRejectionReason || booking.expirationReason;
    return {
      status: "failed" as const,
      color: "red" as const,
      icon: <IconAlertTriangle size={18} />,
      title: "Sorry, your booking was rejected",
      message: reason
        ? `Booking completed with attention needed. Reason: ${reason}`
        : "Booking completed with attention needed. The vendor did not approve this booking request."
    };
  }

  return null;
}

interface PendingBookingPayload extends CreateCustomerBookingRequest {
  bookingVerificationToken: string;
  organizerCampaignOptIn?: boolean;
}

// CUSTOMER PRESENTATION CONTRACT START
export interface BookingRequestPresentationModel {
  booking: CustomerBookingResponse["booking"] | null;
  requiresPaymentProof: boolean;
  vendorDecision: ReturnType<typeof getVendorDecision>;
  paymentReference: string;
  setPaymentReference: (value: string) => void;
  paymentProofFile: File | null;
  setPaymentProofFile: (value: File | null) => void;
  proofSubmitting: boolean;
  handleSubmitPaymentProof: () => Promise<void>;
  refreshSubmittedBooking: () => Promise<void>;
  backToVendorPath: string;
  vendor: PublicVendorProfile | null;
  locationOptions: Array<{ value: string; label: string }>;
  selectedLocationSlug: string;
  setSelectedLocationSlug: (value: string) => void;
  locationServices: PublicVendorService[];
  selectedBundleServiceSlugs: string[];
  selectServices: (values: string[]) => void;
  resourceMode: boolean;
  resourceBooking: boolean;
  showBookingTypeTabs: boolean;
  resourceCatalog: BookingCatalogV4 | null;
  resourceQuoteStatus: "idle" | "loading" | "ready" | "error" | "conflict";
  resourceQuoteRows: Array<{serviceId:string;serviceName:string;amountCents:number|null;currency:string}>;
  resourceQuoteTotalCents: number | null;
  resourceQuoteCurrency: string;
  resourceQuoteError: string;
  retryResourceQuote: () => void;
  resourceSelectionIncomplete: boolean;
  resourceSelectionError: string;
  catalogError: string;
  retryResourceCatalog: () => void;
  slotsError: string;
  slotsNeedCatalogRefresh: boolean;
  retrySlots: () => void;
  resourceEditor: ReactNode;
  changeBookingType: (resources: boolean) => void;
  getBundleItemQuantity: (service: PublicVendorService) => number;
  getBundleItemBounds: (service: PublicVendorService) => { min: number; max: number };
  updateServiceQuantity: (service: PublicVendorService, quantity: number) => void;
  executionMode: "parallel" | "sequential";
  changeExecutionMode: (value: "parallel" | "sequential") => void;
  resourceExecutionMode: "parallel" | "sequential";
  changeResourceExecutionMode: (value: "parallel" | "sequential") => void;
  resourceSelectionCount: number;
  resourceSelectedServiceCount: number;
  resourceVisitDurationMinutes: number;
  resourceScheduleSegments: Array<{label:string;startsAt:string;endsAt:string}>;
  bundleVisitDurationMinutes: number;
  selectedBundleServices: PublicVendorService[];
  bookingDate: string;
  setBookingDate: (value: string) => void;
  slots: BookingSlotSummary[];
  slotsLoading: boolean;
  availabilityScope: string;
  slotsCurrentScope: boolean;
  selectedSlot: BookingSlotSummary | null;
  selectedSlotStartAt: string;
  setSelectedSlotStartAt: (value: string) => void;
  slotPickerLabel: string;
  slotIntervalLabel: string;
  accountContact: { name: string; email: string; phone: string } | null;
  customerName: string;
  setCustomerName: (value: string) => void;
  customerEmail: string;
  setCustomerEmail: (value: string) => void;
  customerPhone: string;
  setCustomerPhone: (value: string) => void;
  notes: string;
  setNotes: (value: string) => void;
  payableAmountCents: number;
  otp: BookingOtpResponse | null;
  otpCode: string;
  setOtpCode: (value: string) => void;
  resendSecondsRemaining: number;
  resendOtpLabel: string;
  resendOtp: () => Promise<void>;
  submitting: boolean;
  error: string;
  handleSubmit: (event?: FormEvent<HTMLFormElement>) => Promise<void>;
}
export function resolveBookingContact(
  useAccountContact: boolean,
  account: BookingRequestPresentationModel["accountContact"],
  form: { customerName: string; customerEmail: string; customerPhone: string }
) {
  if (!useAccountContact || !account) return form;
  return {
    customerName: account.name.trim() ? account.name : form.customerName,
    customerEmail: account.email.trim() ? account.email : form.customerEmail,
    customerPhone: account.phone.trim() ? account.phone : ""
  };
}
// CUSTOMER PRESENTATION CONTRACT END

export default function BookingRequestPage({ renderPresentation, renderResourceSelection }: {
  renderPresentation?: (model: BookingRequestPresentationModel) => ReactNode;
  renderResourceSelection?: (model: BookingSelectionPresentationModel) => ReactNode;
} = {}) {
  const { tenantSlug = "", serviceSlug = "", bookingId = "" } = useParams<{
    tenantSlug: string;
    serviceSlug?: string;
    bookingId?: string;
  }>();
  const location = useLocation();
  const navigate = useNavigate();

  const selectedLocationFromQuery = useMemo(() => new URLSearchParams(location.search).get("location") || "", [location.search]);

  const { token, user, loading: authLoading } = useAuth();
  const [vendor, setVendor] = useState<PublicVendorProfile | null>(null);
  const [selectedLocationSlug, setSelectedLocationSlug] = useState("");
  const [selectedServiceSlug, setSelectedServiceSlug] = useState(serviceSlug);
  const [selectedBundleServiceSlugs, setSelectedBundleServiceSlugs] = useState<string[]>(serviceSlug ? [serviceSlug] : []);
  const [bundleQuantities, setBundleQuantities] = useState<Record<string, number>>({});
  const [executionMode, setExecutionMode] = useState<"parallel" | "sequential">("parallel");
  const [resourceExecutionMode, setResourceExecutionMode] = useState<"parallel" | "sequential">("parallel");
  const [locationServices, setLocationServices] = useState<Array<PublicVendorService & { capacity: number }>>([]);
  const [bookingDate, setBookingDate] = useState(getDefaultBookingDate);
  const [bookingQuantity, setBookingQuantity] = useState(1);
  const [slots, setSlots] = useState<BookingSlotSummary[]>([]);
  const [calendarMonth, setCalendarMonth] = useState<Date | null>(null);
  const [selectedSlotStartAt, setSelectedSlotStartAt] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [notes, setNotes] = useState("");

  const [otp, setOtp] = useState<BookingOtpResponse | null>(null);
  const [otpCode, setOtpCode] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [bookingVerificationToken, setBookingVerificationToken] = useState("");
  const [booking, setBooking] = useState<CustomerBookingResponse["booking"] | null>(null);
  const submittedBookingMatches = Boolean(bookingId && booking?.id === bookingId && booking.tenantSlug === tenantSlug);
  const [submittedBookingLoading, setSubmittedBookingLoading] = useState(Boolean(bookingId));
  const [paymentReference, setPaymentReference] = useState("");
  const [paymentProofFile, setPaymentProofFile] = useState<File | null>(null);

  const [loading, setLoading] = useState(true);
  const [resourceCatalog,setResourceCatalog]=useState<BookingCatalogV4|null>(null);
  const [resourceSelections,setResourceSelections]=useState<BookingServiceSelectionV4[]>([]);
  const [resourceBookingChoice,setResourceBookingChoice]=useState<{scopeKey:string;resources:boolean}|null>(null);
  const [catalogRetry,setCatalogRetry]=useState(0);
  const [catalogError,setCatalogError]=useState("");
  const [slotsError,setSlotsError]=useState("");
  const [slotsNeedCatalogRefresh,setSlotsNeedCatalogRefresh]=useState(false);
  const [slotsRetry,setSlotsRetry]=useState(0);
  const [availabilityNow,setAvailabilityNow]=useState(Date.now);
  const formRetryAtRef=useRef(0);
  const catalogScopeRef=useRef("");
  const slotsScopeRef=useRef("");
  const staleCatalogRefreshKeyRef=useRef("");
  const bookingAvailabilityEpochRef=useRef(0);
  const [resourceSelectionError,setResourceSelectionError]=useState("");
  const [resourceRequestKey]=useState(()=>crypto.randomUUID());
  const bookingFlowAvailability=getCustomerBookingFlowAvailability(resourceCatalog,locationServices);
  const hasResourceBookingServices=Boolean(resourceCatalog?.enabled&&resourceCatalog.resourceServiceIds?.length);
  const showBookingTypeTabs=bookingFlowAvailability.showTabs;
  const resourceBookingScopeKey=`${vendor?.slug||tenantSlug}:${selectedLocationSlug}`;
  const effectiveResourceBooking=shouldUseResourceBooking(resourceCatalog,serviceSlug,resourceBookingScopeKey,resourceBookingChoice,bookingFlowAvailability.resourceOnly);
  const resourceMode=Boolean(hasResourceBookingServices&&effectiveResourceBooking);
  const resourceSelectionComplete=isCompleteCustomerBookingSelection(resourceCatalog,resourceSelections);
  const resourceNamedMemberConflict = resourceMode
    ? findBookingNamedMemberConflict(resourceCatalog,resourceSelections,resourceExecutionMode)
    : null;
  const resourceNamedMemberConflictMessage=getBookingNamedMemberConflictMessage(resourceNamedMemberConflict);
  const resourceSelectionIncomplete=Boolean(resourceMode&&resourceSelections.length&&!resourceSelectionComplete);
  const resourceCatalogVersion=resourceCatalog?.catalogVersion;
  const resourcePayload=useMemo(()=>resourceMode?{selectionContractVersion:4 as const,catalogVersion:resourceCatalogVersion!,serviceSelections:resourceSelections,requestKey:resourceRequestKey}:{} ,[resourceMode,resourceCatalogVersion,resourceSelections,resourceRequestKey]);
  const resourceQuoteRequestKey = resourceMode && vendor && selectedLocationSlug && resourceCatalogVersion && resourceSelectionComplete && !resourceNamedMemberConflict
    ? createResourceBookingQuoteKey({tenantSlug:vendor.slug,locationSlug:selectedLocationSlug,catalogVersion:resourceCatalogVersion,serviceSelections:resourceSelections,executionMode:resourceExecutionMode})
    : "";
  const [resourceQuoteRetry,setResourceQuoteRetry]=useState(0);
  const [resourceQuoteState,setResourceQuoteState]=useState<ResourceBookingQuoteState>({status:"idle",key:""});
  const currentResourceQuote = resourceQuoteState.status === "ready" && resourceQuoteState.key === resourceQuoteRequestKey
    ? resourceQuoteState.quote
    : null;
  const resourceQuoteStatus = getResourceBookingQuoteStatus(Boolean(resourceNamedMemberConflict), resourceQuoteRequestKey, resourceQuoteState);
  const selectedResourceQuoteRows = resourceSelections.map(root => {
    const service=resourceCatalog?.services.find(item=>item.id===root.serviceId);
    const line=currentResourceQuote?.lines.find(item=>item.serviceId===root.serviceId);
    return {serviceId:root.serviceId,serviceName:service?.name||"Selected service",amountCents:line?.amountCents??null,currency:currentResourceQuote?.currency||"PHP"};
  });
  const resourceQuoteError = getResourceBookingQuoteError(resourceNamedMemberConflictMessage, resourceQuoteStatus, resourceQuoteState, resourceQuoteRequestKey, resourceExecutionMode);

  useEffect(() => {
    if (!resourceQuoteRequestKey || !resourceMode || !token || !vendor || !resourceCatalogVersion || bookingId) {
      setResourceQuoteState({status:"idle",key:""});
      return undefined;
    }
    const controller = new AbortController();
    setResourceQuoteState({status:"loading",key:resourceQuoteRequestKey});
    void apiRequest<BookingResourcePriceQuoteV4>("/account/bookings/resource-quote",{
      method:"POST",token,signal:controller.signal,
      body:{...resourcePayload,tenantSlug:vendor.slug,locationSlug:selectedLocationSlug,executionMode:resourceExecutionMode,bookingQuantity:1}
    }).then(quote => {
      if (controller.signal.aborted) return;
      if (!isValidResourceBookingPriceQuote(quote,resourceCatalogVersion,resourceSelections.map(root=>root.serviceId))) {
        setResourceQuoteState({status:"error",key:resourceQuoteRequestKey,message:"The current price could not be confirmed. Review your selections or contact the vendor."});
        return;
      }
      setResourceQuoteState({status:"ready",key:resourceQuoteRequestKey,quote});
    }).catch(quoteError => {
      if (controller.signal.aborted) return;
      const code=typeof quoteError==="object"&&quoteError!==null&&"code" in quoteError&&typeof quoteError.code==="string"?quoteError.code:undefined;
      const message=code==="BOOKING_CATALOG_CHANGED"
        ? "Service settings changed. Refresh the service list and review your selections."
        : code==="BOOKING_PRICE_UNAVAILABLE"||code==="BOOKING_PRICE_CURRENCY_MISMATCH"
          ? "The vendor has not configured a price for this selection yet. Contact the vendor before booking."
          : getErrorMessage(quoteError,"Could not calculate the current price. Try again.");
      setResourceQuoteState({status:"error",key:resourceQuoteRequestKey,message,code});
    });
    return () => controller.abort();
  },[resourceQuoteRequestKey,resourceMode,token,vendor,resourceCatalogVersion,bookingId,resourcePayload,selectedLocationSlug,resourceExecutionMode,resourceSelections,resourceQuoteRetry]);

  const [slotsLoading, setSlotsLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [proofSubmitting, setProofSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(()=>{
    if(!token||!vendor||!selectedLocationSlug||bookingId)return;
    const scopedVendor=vendor;
    const scope=`${token}:${vendor.slug}:${selectedLocationSlug}`;
    const scopeChanged=catalogScopeRef.current!==scope;
    catalogScopeRef.current=scope;
    if(scopeChanged){
      setResourceCatalog(null);setCatalogError("");setSlots([]);setSelectedSlotStartAt("");
    }
    let active=true;
    let controller:AbortController|undefined;
    let failures=0;
    const refreshTimer=createVisibleBookingRefreshTimer(refresh,()=>formRetryAtRef.current,()=>active);
    function refresh(){
      if(!active||document.visibilityState!=="visible"||controller)return;
      if(formRetryAtRef.current>Date.now()){refreshTimer.schedule(formRetryAtRef.current-Date.now());return;}
      controller=new AbortController();
      const requestController=controller;
      void apiRequest<BookingCatalogV4>(`/account/bookings/resource-catalog?tenantSlug=${encodeURIComponent(scopedVendor.slug)}&locationSlug=${encodeURIComponent(selectedLocationSlug)}`,{token,signal:requestController.signal})
        .then(data=>{
          if(!active||requestController.signal.aborted)return;
          failures=0;setCatalogError("");
          setResourceCatalog(current=>sameBookingCatalog(current,data)?current:data);
          refreshTimer.schedule(CATALOG_RECONCILE_MS);
        }).catch(requestError=>{
          if(!active||requestController.signal.aborted)return;
          failures++;
          if(requestError instanceof ApiError&&requestError.status===429)formRetryAtRef.current=Math.max(formRetryAtRef.current,requestError.retryAt||0);
          const message=getErrorMessage(requestError);
          setCatalogError(message);
          refreshTimer.schedule(nextBookingRefreshDelay(failures,formRetryAtRef.current));
        }).finally(()=>{if(controller===requestController)controller=undefined;});
    }
    const onVisibility=()=>{
      if(document.visibilityState==="visible"){refreshTimer.resume();return;}
      refreshTimer.pause();
      if(controller){controller.abort();controller=undefined;refreshTimer.dueNow();}
    };
    document.addEventListener("visibilitychange",onVisibility);
    refreshTimer.schedule(0);
    return()=>{active=false;refreshTimer.stop();controller?.abort();document.removeEventListener("visibilitychange",onVisibility);};
  },[token,vendor,selectedLocationSlug,bookingId,catalogRetry]);
  const changeResourceSelections=(next:BookingServiceSelectionV4[])=>{
    setResourceSelectionError("");
    setError("");
    setResourceSelections(next);setExecutionMode('parallel');setBookingQuantity(1);
    const slugs=next.map(root=>resourceCatalog?.services.find(service=>service.id===root.serviceId)?.slug||'').filter(Boolean);
    setSelectedBundleServiceSlugs(slugs);setSelectedServiceSlug(slugs[0]||'');setSelectedSlotStartAt('');
  };

  useEffect(() => {
    if (error) {
      showCustomerError(error, "Could not continue booking");
    }
  }, [error]);

  useEffect(() => {
    if (!bookingId || !token) return;
    const controller = new AbortController();
    setSubmittedBookingLoading(true);
    setError("");
    apiRequest<CustomerBookingDetailResponse>(`/account/bookings/${encodeURIComponent(bookingId)}`, {
      token, signal: controller.signal
    }).then((data) => {
      if (controller.signal.aborted) return;
      if (data.booking.tenantSlug !== tenantSlug) throw new Error("Booking not found for this vendor.");
      setBooking(data.booking);
      setSelectedLocationSlug(data.booking.locationSlug);
    }).catch((loadError) => {
      if (!controller.signal.aborted) {
        setError(getErrorMessage(loadError));
      }
    }).finally(() => {
      if (!controller.signal.aborted) setSubmittedBookingLoading(false);
    });
    return () => controller.abort();
  }, [bookingId, tenantSlug, token]);

  useEffect(() => {
    if (booking && !bookingId) {
      navigate(`/lists/bookings/${encodeURIComponent(booking.id)}`, { replace: true });
    }
  }, [booking, bookingId, navigate]);

  useEffect(() => {
    if (bookingId) {
      setLoading(false);
      return;
    }
    if (!tenantSlug) {
      setError("Vendor not found.");
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setError("");

    apiRequest<PublicVendorProfileResponse>(`/public/vendors/${tenantSlug}`)
      .then((vendorData) => {
        if (!active) {
          return;
        }
        setVendor(vendorData.vendor);
        setSelectedLocationSlug((current) => {
          if (current) {
            return current;
          }

          if (
            selectedLocationFromQuery &&
            vendorData.vendor.locations.some((location) => location.slug === selectedLocationFromQuery)
          ) {
            return selectedLocationFromQuery;
          }

          return vendorData.vendor.location.slug || vendorData.vendor.locations[0]?.slug || "";
        });
      })
      .catch((loadError) => {
        if (active) {
          setError(getErrorMessage(loadError));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [bookingId, tenantSlug, selectedLocationFromQuery]);

  useEffect(() => {
    if (!user) {
      return;
    }

    setCustomerName((current) => current || user.name || "");
    setCustomerEmail((current) => current || user.email || "");
    setCustomerPhone((current) => current || user.phone || "");
  }, [user]);

  useEffect(() => {
    if (bookingId || !vendor || !selectedLocationSlug) {
      setLocationServices([]);
      return;
    }

    const controller = new AbortController();
    apiRequest<{ services: Array<PublicVendorService & { capacity: number; locationServiceId: string }> }>(
      `/public/vendors/${vendor.slug}/locations/${selectedLocationSlug}/services`,
      { signal: controller.signal }
    )
      .then((data) => {
        setLocationServices(data.services);
        setSelectedServiceSlug((current) => {
          const currentService = data.services.find((service) => service.slug === current);
          if (currentService && ((true))) {
            return current;
          }
          const defaultService = data.services[0];
          return defaultService?.slug || "";
        });
      })
      .catch((serviceError) => {
        if (!controller.signal.aborted) {
          setLocationServices([]);
          setError(getErrorMessage(serviceError));
        }
      });

    return () => controller.abort();
  }, [bookingId, selectedLocationSlug, vendor]);

  const selectedService = useMemo(
    () => locationServices.find((service) => service.slug === selectedServiceSlug) || null,
    [locationServices, selectedServiceSlug]
  );
  const selectedBundleServices = useMemo(() => {
    {
      const selectedSlugs = new Set(selectedBundleServiceSlugs);
      const services = locationServices.filter((service) => selectedSlugs.has(service.slug));
      return selectedService
        ? [selectedService, ...services.filter((service) => service.slug !== selectedService.slug)]
        : services;
    }

  }, [
    locationServices,
    selectedBundleServiceSlugs,
    selectedService
  ]);
  const synchronizedBounds = useMemo(() => sharedDurationUnitBounds(selectedBundleServices, executionMode), [executionMode, selectedBundleServices]);
  const shouldSynchronizeTogetherQuantities = synchronizedBounds !== null;
  const primaryBounds = synchronizedBounds || durationUnitBounds(selectedService);
  const quantityForRequest = clampDurationUnits(bookingQuantity, primaryBounds);
  const getBundleItemBounds = useCallback((service: PublicVendorService) => {
    return bundleDurationUnitBounds(service, selectedBundleServices, synchronizedBounds);
  }, [selectedBundleServices, synchronizedBounds]);
  const getBundleItemQuantity = useCallback((service: PublicVendorService) => {
    const bounds = getBundleItemBounds(service);
    return clampDurationUnits(service.slug === selectedServiceSlug ? bookingQuantity : bundleQuantities[service.slug] ?? bounds.min, bounds);
  }, [bookingQuantity, bundleQuantities, selectedServiceSlug, getBundleItemBounds]);
  const bundleAmountCents = selectedBundleServices.reduce((sum, service) => {
    return sum + getServiceLineAmountCents(service, getBundleItemQuantity(service));
  }, 0);
  const payableAmountCents = bundleAmountCents;

  const isMobileViewport = useMediaQuery("(max-width: 47.99em)");

  useEffect(() => {
    setBookingQuantity((current) => clampDurationUnits(current, { min: primaryBounds.min, max: primaryBounds.max }));
  }, [primaryBounds.min, primaryBounds.max]);

  useEffect(() => {
    if ((!selectedServiceSlug)) {
      return;
    }
    setSelectedBundleServiceSlugs((current) => current.includes(selectedServiceSlug)
      ? current
      : [selectedServiceSlug, ...current]);
  }, [selectedServiceSlug]);

  useEffect(() => {
    if (!shouldSynchronizeTogetherQuantities) {
      return;
    }

    const synchronizedQuantity = clampDurationUnits(bookingQuantity, synchronizedBounds!);
    if (synchronizedQuantity !== bookingQuantity) {
      setBookingQuantity(synchronizedQuantity);
    }
    setBundleQuantities((current) => {
      const next = { ...current };
      let changed = false;

      for (const service of selectedBundleServices) {
        if (service.slug === selectedServiceSlug || next[service.slug] === synchronizedQuantity) {
          continue;
        }
        next[service.slug] = synchronizedQuantity;
        changed = true;
      }

      return changed ? next : current;
    });
  }, [bookingQuantity, synchronizedBounds, selectedBundleServices, selectedServiceSlug, shouldSynchronizeTogetherQuantities]);

  const updateServiceQuantity = useCallback((service: PublicVendorService, quantity: number) => {
    setSelectedSlotStartAt("");

    if (shouldSynchronizeTogetherQuantities) {
      setBookingQuantity(quantity);
      setBundleQuantities((current) => {
        const next = { ...current };
        for (const selectedService of selectedBundleServices) {
          if (selectedService.slug !== selectedServiceSlug) {
            next[selectedService.slug] = quantity;
          }
        }
        return next;
      });
      return;
    }

    if (service.slug === selectedServiceSlug) {
      setBookingQuantity(quantity);
      return;
    }
    setBundleQuantities((current) => ({ ...current, [service.slug]: quantity }));
  }, [selectedBundleServices, selectedServiceSlug, shouldSynchronizeTogetherQuantities]);

  const availabilityScope=JSON.stringify([token,vendor?.slug,selectedLocationSlug,selectedServiceSlug,bookingDate,resourceMode,resourcePayload,resourceExecutionMode,executionMode,selectedBundleServices.map(service=>[service.slug,getBundleItemQuantity(service)]),quantityForRequest]);
  useEffect(() => {
    if (bookingId || !vendor || !selectedLocationSlug || !selectedServiceSlug || !bookingDate || !resourceCatalog || booking) {
      bookingAvailabilityEpochRef.current++;
      setSlots([]);
      setSlotsLoading(false);
      setSelectedSlotStartAt("");
      setOtp(null);setOtpCode("");setBookingVerificationToken("");
      setSlotsError("");
      setSlotsNeedCatalogRefresh(false);
      return;
    }
    const scopedVendor=vendor;

    if (!canRequestCustomerBookingSlots(resourceMode, resourceCatalog, resourceSelections, resourceExecutionMode)) {
      bookingAvailabilityEpochRef.current++;
      setSlots([]);
      setSlotsLoading(false);
      setSelectedSlotStartAt("");
      setOtp(null);
      setOtpCode("");
      setBookingVerificationToken("");
      setSlotsError("");
      setSlotsNeedCatalogRefresh(false);
      return;
    }

    const scope=availabilityScope;
    const scopeChanged=slotsScopeRef.current!==scope;
    slotsScopeRef.current=scope;
    if(scopeChanged){
      bookingAvailabilityEpochRef.current++;
      setSlots([]);setSlotsError("");setSlotsNeedCatalogRefresh(false);
      setSelectedSlotStartAt("");setSlotsLoading(true);
      setOtp(null);setOtpCode("");setBookingVerificationToken("");
    }
    let active=true;
    let controller:AbortController|undefined;
    let failures=0;
    const refreshTimer=createVisibleBookingRefreshTimer(refresh,()=>formRetryAtRef.current,()=>active);
    let waitingForCatalogChange=false;

    const requestedItems = selectedBundleServices.map((service) => ({
      serviceSlug: service.slug,
      bookingQuantity: getBundleItemQuantity(service)
    }));
    function refresh(){
      if(!active||waitingForCatalogChange||document.visibilityState!=="visible"||controller)return;
      if(formRetryAtRef.current>Date.now()){refreshTimer.schedule(formRetryAtRef.current-Date.now());return;}
      controller=new AbortController();
      const requestController=controller;
      const request = resourceMode
      ? apiRequest<{slots:BookingSlotSummary[]}> ("/account/bookings/resource-slots",{method:"POST",token,signal:requestController.signal,body:{...resourcePayload,tenantSlug:scopedVendor.slug,locationSlug:selectedLocationSlug,date:formatDateInputValue(bookingDate),executionMode:resourceExecutionMode,bookingQuantity:1}})
      : requestedItems.length > 1
      ? apiRequest<{ slots: BookingSlotSummary[] }>(
          `/public/vendors/${scopedVendor.slug}/locations/${selectedLocationSlug}/composed-slots`,
          {
            method: "POST",
            signal: requestController.signal,
            body: {
              date: formatDateInputValue(bookingDate),
              executionMode,
              items: requestedItems,
              includeGroupFundedHolds: false
            }
          }
        )
      : apiRequest<BookingSlotsResponse>(
          `/public/vendors/${scopedVendor.slug}/locations/${selectedLocationSlug}/services/${selectedServiceSlug}/slots?date=${encodeURIComponent(formatDateInputValue(bookingDate))}&bookingQuantity=${quantityForRequest}${""}`,
          { signal: requestController.signal }
        );

    request
      .then((data) => {
        if(!active||requestController.signal.aborted)return;
        failures=0;setSlotsError("");setSlotsNeedCatalogRefresh(false);
        setSlots(data.slots || []);
        refreshTimer.schedule(SLOT_RECONCILE_MS);
      })
      .catch((slotError) => {
        if (!active||requestController.signal.aborted) {
          return;
        }
        failures++;
        if(slotError instanceof ApiError&&slotError.status===429)formRetryAtRef.current=Math.max(formRetryAtRef.current,slotError.retryAt||0);
        if(slotError instanceof ApiError&&slotError.code==="BOOKING_CATALOG_CHANGED"){
          waitingForCatalogChange=true;
          bookingAvailabilityEpochRef.current++;
          setSlotsError("Service settings changed. Update services and available times.");
          setSlotsNeedCatalogRefresh(true);
          setOtp(null);setOtpCode("");setBookingVerificationToken("");
          const staleKey=`${scopedVendor.slug}:${selectedLocationSlug}:${resourceCatalogVersion}`;
          if(staleCatalogRefreshKeyRef.current!==staleKey){
            staleCatalogRefreshKeyRef.current=staleKey;
            setCatalogRetry(value=>value+1);
          }
          return;
        }
        setSlotsNeedCatalogRefresh(false);
        if (isNamedMemberDuplicateResponse(slotError)) {
          setResourceSelectionError(resourceExecutionMode === "parallel"
            ? "A staff member, room, or piece of equipment is selected more than once for services that start together. Choose different options or schedule the services back-to-back."
            : "A staff member, room, or piece of equipment is selected more than once within the same service. Choose a different option.");
          setSlots([]);
        } else if (isIncompleteSelectionResponse(slotError)) {
          setResourceSelectionError("Finish selecting staff, rooms, or equipment for each service, including required add-ons, to see available times.");
          setSlots([]);
        } else {
          setSlotsError(getErrorMessage(slotError));
        }
        refreshTimer.schedule(nextBookingRefreshDelay(failures,formRetryAtRef.current));
      })
      .finally(() => {
        if(active&&!requestController.signal.aborted){
          setSlotsLoading(false);
        }
        if(controller===requestController)controller=undefined;
      });
    }
    const onVisibility=()=>{
      if(document.visibilityState!=="visible"){
        refreshTimer.pause();
        if(controller){controller.abort();controller=undefined;refreshTimer.dueNow();}
      }else refreshTimer.resume();
    };
    document.addEventListener("visibilitychange",onVisibility);
    refreshTimer.schedule(0);
    return()=>{active=false;refreshTimer.stop();controller?.abort();document.removeEventListener("visibilitychange",onVisibility);};
  }, [booking, bookingId, bookingDate, executionMode, resourceExecutionMode, getBundleItemQuantity, quantityForRequest, selectedBundleServices, selectedLocationSlug, selectedServiceSlug, vendor, resourceMode, resourceCatalog, resourceCatalogVersion, resourcePayload, resourceSelections, token, slotsRetry, availabilityScope]);

  const loadSubmittedBooking = useCallback(async () => {
    if (!token || !booking) {
      return;
    }

    const data = await apiRequest<CustomerBookingDetailResponse>(`/account/bookings/${booking.id}`, { token });
    setBooking(data.booking);
  }, [booking, token]);

  useEffect(() => {
    if (!booking || !token) {
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      void loadSubmittedBooking().catch(() => undefined);
    }, 10000);

    return () => window.clearInterval(intervalId);
  }, [booking, loadSubmittedBooking, token]);

  useEffect(()=>{
    const timer=window.setInterval(()=>setAvailabilityNow(Date.now()),15_000);
    return()=>window.clearInterval(timer);
  },[]);
  const visibleSlots=useMemo(()=>availableBookingSlots(slots,availabilityNow),[slots,availabilityNow]);
  const selectedSlot = useMemo(() => {
    const selectedTimestamp = toTimestamp(selectedSlotStartAt);
    if (Number.isNaN(selectedTimestamp)||selectedTimestamp<=availabilityNow) {
      return null;
    }

    const matchingSlot = slots.find((slot) => slot.startAt === selectedSlotStartAt)
      || slots.find((slot) => toTimestamp(slot.startAt) === selectedTimestamp);
    return matchingSlot?.isAvailable ? matchingSlot : null;
  }, [selectedSlotStartAt, slots, availabilityNow]);

  useEffect(() => {
    if (!otp || !selectedSlotStartAt || (selectedSlot?.isAvailable && toTimestamp(selectedSlotStartAt) > availabilityNow)) return;
    bookingAvailabilityEpochRef.current++;
    setOtp(null);setOtpCode("");setBookingVerificationToken("");
    setSelectedSlotStartAt("");
  }, [otp, selectedSlotStartAt, selectedSlot, availabilityNow]);

  const locationOptions = useMemo(
    () => vendor?.locations.map((location) => ({
      value: location.slug,
      label: [location.name, location.city, location.province].filter(Boolean).join(", ")
    })) || [],
    [vendor]
  );
  const slotIntervalLabel = useMemo(() => {
    if (visibleSlots.length < 2) {
      return "Choose an available start time.";
    }

    const firstStart = toTimestamp(visibleSlots[0]?.startAt);
    const secondStart = toTimestamp(visibleSlots[1]?.startAt);
    const intervalMinutes = Math.round((secondStart - firstStart) / (60 * 1000));

    return Number.isFinite(intervalMinutes) && intervalMinutes > 0
      ? `Start times are offered every ${formatDuration(intervalMinutes)}.`
      : "Choose an available start time.";
  }, [visibleSlots]);
  const bundleVisitDurationMinutes = selectedBundleServices.reduce((total, service) => {
    const duration = service.durationMinutes * getBundleItemQuantity(service);
    return executionMode === "sequential" ? total + duration : Math.max(total, duration);
  }, 0);
  const resourceStageDurations = getResourceBookingStageDurations(resourceCatalog,resourceSelections);
  const resourceSelectionCount = resourceSelections.reduce((total, root) => total + root.resources.length, 0);
  const resourceVisitDurationMinutes = getResourceBookingVisitDurationMinutes(resourceStageDurations,resourceExecutionMode);
  let resourceScheduleCursor = selectedSlot ? toTimestamp(selectedSlot.startAt) : Number.NaN;
  const resourceScheduleSegments = resourceMode && Number.isFinite(resourceScheduleCursor)
    ? resourceSelections.flatMap((root, rootIndex) => {
      const service = resourceCatalog?.services.find(item => item.id === root.serviceId);
      if (!service || !resourceCatalog) return [];
      const stageStart = resourceExecutionMode === "sequential" ? resourceScheduleCursor : toTimestamp(selectedSlot!.startAt);
      const segments = root.resources.flatMap(resource => getResourceScheduleSegments(resourceCatalog, service, resource, stageStart));
      if (resourceExecutionMode === "sequential") {
        resourceScheduleCursor = stageStart + (resourceStageDurations[rootIndex] || 0) * 60000;
      }
      return segments;
    })
    : [];
  const slotPickerLabel = resourceMode?"Available start times for your selected services":`Available start times — ${formatDuration(bundleVisitDurationMinutes || selectedService?.durationMinutes || 0)} booking`;
  const unavailableSlotResourceLabel = selectedBundleServices.length === 1
    ? selectedBundleServices[0]?.name || "This service"
    : "A selected service";
  const slotCarouselGroups = useMemo(() => {
    const groupSize = isMobileViewport ? 4 : 1;
    return visibleSlots.reduce<BookingSlotSummary[][]>((groups, slot, index) => {
      if (index % groupSize === 0) {
        groups.push([]);
      }
      groups[groups.length - 1].push(slot);
      return groups;
    }, []);
  }, [isMobileViewport, visibleSlots]);
  const requiresPaymentProof = Boolean(booking
    ? booking.serviceManualPaymentRequired
    : selectedService?.manualPaymentRequired);
  const vendorDecision = getVendorDecision(booking);
  const currentFlowStep = getBookingFlowStep(booking, otp, requiresPaymentProof, Boolean(vendorDecision));
  const manualPaymentDestination = booking?.manualPaymentDestination || null;
  const resendAvailableAtMs = otp ? toTimestamp(otp.resendAvailableAt) : 0;
  const resendSecondsRemaining = Math.max(0, Math.ceil((resendAvailableAtMs - now) / 1000));
  const resendOtpLabel =
    resendSecondsRemaining > 0
      ? `Resend code in ${Math.floor(resendSecondsRemaining / 60)}:${String(resendSecondsRemaining % 60).padStart(2, "0")}`
      : "Resend code";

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

  const accountContact = token && user
    ? { name: user.name || "", email: user.email || "", phone: user.phone || "" }
    : null;
  const bookingContact = resolveBookingContact(Boolean(renderPresentation), accountContact, {
    customerName, customerEmail, customerPhone
  });

  function buildBookingRequestFields(scopedVendor: NonNullable<typeof vendor>, selectedBookingSlot: NonNullable<typeof selectedSlot>) {
    return {
      tenantSlug: scopedVendor.slug,
      locationSlug: selectedLocationSlug,
      serviceSlug: selectedServiceSlug,
      scheduledStartAt: String(selectedBookingSlot.startAt),
      ...resourcePayload,
      bookingQuantity: resourceMode?1:quantityForRequest,
      executionMode:resourceMode?resourceExecutionMode:executionMode,
      bundleItems: resourceMode?resourceSelections.map(root=>({serviceSlug:resourceCatalog!.services.find(service=>service.id===root.serviceId)!.slug,bookingQuantity:1})):selectedBundleServices.map((service) => ({
        serviceSlug: service.slug,
        bookingQuantity: getBundleItemQuantity(service)
      })),
      ...bookingContact,
      notes
    };
  }

  function buildBookingPayload(verificationToken: string): PendingBookingPayload {
    if (!vendor || !selectedSlot) {
      throw new Error("Select an available booking slot.");
    }
    return {...buildBookingRequestFields(vendor,selectedSlot),bookingVerificationToken:verificationToken};
  }

  const submitBooking = useCallback(async (payload: PendingBookingPayload) => {
    if (!token) {
      return;
    }

    const response = await apiRequest<CustomerBookingResponse, CreateCustomerBookingRequest>("/account/bookings", {
      method: "POST",
      token,
      body: payload
    });
    sessionStorage.removeItem(getPendingStorageKey(payload.tenantSlug));
    setBooking(response.booking);
    showCustomerSuccess("Booking request created", "Your booking request is ready for the next step.");
  }, [token]);

  if (authLoading || loading || (user && bookingId && submittedBookingLoading)) {
    return <Card className="finazze-auth-card">Loading booking flow...</Card>;
  }

  if (!user) {
    const params = new URLSearchParams();
    if (selectedLocationSlug) {
      params.set("location", selectedLocationSlug);
    }

    const nextPath = bookingId ? location.pathname : `${serviceSlug ? `/vendors/${tenantSlug}/book/${serviceSlug}` : `/vendors/${tenantSlug}/book`}${
      params.toString() ? `?${params.toString()}` : ""
    }`;

    return <Navigate to={`/login?next=${encodeURIComponent(nextPath)}`} replace />;
  }

  if (bookingId && !submittedBookingMatches) {
    return <Alert color="red" title="Could not load booking">{error || "This booking is unavailable."}</Alert>;
  }

  async function continueAfterVerification(verificationToken: string) {
    if (!vendor) {
      return;
    }
    await submitBooking(buildBookingPayload(verificationToken));
  }

  function recoverBookingConflict(submitError: unknown) {
    if(!(submitError instanceof ApiError&&submitError.status===409))return;
    setOtp(null);
    setOtpCode("");
    setBookingVerificationToken("");
    setSelectedSlotStartAt("");
    setSlotsRetry(value=>value+1);
    setCatalogRetry(value=>value+1);
  }

  function buildBookingOtpBody(scopedVendor: NonNullable<typeof vendor>, selectedBookingSlot: NonNullable<typeof selectedSlot>) {
    return {...buildBookingRequestFields(scopedVendor,selectedBookingSlot),channel:"email"};
  }

  async function handleSubmit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (submitting) return;
    if (resourceMode && !currentResourceQuote) {
      setError("Wait for the current service price before continuing.");
      return;
    }
    if (!vendor || !selectedServiceSlug || !selectedLocationSlug || !selectedSlot || !token || slotsError || toTimestamp(selectedSlot.startAt)<=Date.now()) {
      setError("Select an available booking slot.");
      return;
    }

    setSubmitting(true);
    setError("");
    const availabilityEpoch=bookingAvailabilityEpochRef.current;

    try {

      if (!otp) {
        const otpResponse = await apiRequest<BookingOtpResponse>(
          `/public/vendors/${vendor.slug}/booking-otp`,
          {
            method: "POST",
            token,
            body: buildBookingOtpBody(vendor, selectedSlot)
          }
        );
        if(availabilityEpoch!==bookingAvailabilityEpochRef.current)return;
        setOtp(otpResponse);
        setOtpCode("");
        showCustomerSuccess("Verification code sent", "Check your email for the booking verification code.");
        return;
      }

      if (!bookingVerificationToken) {
        const verified = await apiRequest<VerifyBookingOtpResponse, VerifyBookingOtpRequest>(
          `/public/vendors/${vendor.slug}/booking-otp/verify`,
          {
            method: "POST",
            body: {
              otpId: otp.otpId,
              code: otpCode
            }
          }
        );
        if(availabilityEpoch!==bookingAvailabilityEpochRef.current)return;
        setBookingVerificationToken(verified.bookingVerificationToken);
        showCustomerSuccess("Email verified", "Your booking request is being created.");
        await continueAfterVerification(verified.bookingVerificationToken);
        return;
      }

      await continueAfterVerification(bookingVerificationToken);
    } catch (submitError) {
      if(availabilityEpoch!==bookingAvailabilityEpochRef.current)return;
      recoverBookingConflict(submitError);
      showCustomerError(getErrorMessage(submitError), "Could not continue booking");
    } finally {
      setSubmitting(false);
    }
  }

  async function resendOtp() {
    if (!otp || !vendor) {
      return;
    }

    setSubmitting(true);
    setError("");
    const availabilityEpoch=bookingAvailabilityEpochRef.current;
    try {
      const nextOtp = await apiRequest<BookingOtpResponse>(
        `/public/vendors/${vendor.slug}/booking-otp/${otp.otpId}/resend`,
        { method: "POST" }
      );
      if(availabilityEpoch!==bookingAvailabilityEpochRef.current)return;
      setOtp(nextOtp);
      setOtpCode("");
      showCustomerSuccess("Verification code resent", "Check your email for the new code.");
    } catch (resendError) {
      if(availabilityEpoch!==bookingAvailabilityEpochRef.current)return;
      showCustomerError(getErrorMessage(resendError), "Could not resend verification code");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitPaymentProof() {
    if (!token || !booking) {
      return;
    }

    const trimmedReference = paymentReference.trim();
    if (!trimmedReference) {
      setError("Payment reference is required.");
      return;
    }

    if (!paymentProofFile) {
      setError("Payment proof image is required.");
      return;
    }

    setProofSubmitting(true);
    setError("");
    try {
      const uploadData = await customerAccountApi.uploadBookingPaymentProof(token, booking.id, paymentProofFile);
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
      setBooking(data.booking);
      setPaymentReference("");
      setPaymentProofFile(null);
      showCustomerSuccess("Payment proof submitted", "The vendor will review your payment proof.");
    } catch (proofError) {
      showCustomerError(getErrorMessage(proofError), "Could not submit payment proof");
    } finally {
      setProofSubmitting(false);
    }
  }

  // CUSTOMER PRESENTATION INJECTION START
  // All Customer stages reuse these existing controller commands.
  if (renderPresentation) {
    return renderPresentation({
      booking, requiresPaymentProof, vendorDecision, paymentReference, setPaymentReference,
      paymentProofFile, setPaymentProofFile, proofSubmitting, handleSubmitPaymentProof,
      refreshSubmittedBooking: loadSubmittedBooking,
      backToVendorPath: `/vendors/${tenantSlug}${selectedLocationSlug ? `?location=${encodeURIComponent(selectedLocationSlug)}` : ""}`,
      vendor, locationOptions, selectedLocationSlug, setSelectedLocationSlug: (value) => {
        if (value === selectedLocationSlug || otp || submitting) return;
        setResourceSelections([]); setResourceCatalog(null); setLocationServices([]); setResourceSelectionError("");
        setError("");
        setSelectedBundleServiceSlugs([]); setSelectedServiceSlug(""); setSelectedSlotStartAt(""); setSlots([]);
        setSelectedLocationSlug(value);
      },
      locationServices, selectedBundleServiceSlugs,
      selectServices: (values) => {
        if (otp || submitting) return;
        if (!values.length) return;
        setSelectedBundleServiceSlugs(values);
        setSelectedServiceSlug(values[0]);
        setSelectedSlotStartAt("");
      },
      resourceMode, resourceBooking: effectiveResourceBooking, showBookingTypeTabs, resourceCatalog, catalogError, slotsError, slotsNeedCatalogRefresh,
      resourceQuoteStatus, resourceQuoteRows:selectedResourceQuoteRows,
      resourceQuoteTotalCents:currentResourceQuote?.totalCents??null,
      resourceQuoteCurrency:currentResourceQuote?.currency||"PHP",resourceQuoteError,
      retryResourceQuote:()=>{
        if(resourceQuoteState.status==="error"&&resourceQuoteState.key===resourceQuoteRequestKey&&resourceQuoteState.code==="BOOKING_CATALOG_CHANGED")setCatalogRetry(value=>value+1);
        setResourceQuoteRetry(value=>value+1);
      },
      resourceSelectionIncomplete, resourceSelectionError,
      retryResourceCatalog: () => { setResourceSelectionError(""); setError(""); setCatalogRetry(value => value + 1); },
      retrySlots: () => {
        if(slotsNeedCatalogRefresh)setCatalogRetry(value=>value+1);
        else setSlotsRetry(value=>value+1);
      },
      resourceEditor: resourceMode ? <BookingSelectionEditorV4 renderPresentation={renderResourceSelection} catalog={resourceCatalog!} value={resourceSelections} onChange={changeResourceSelections} executionMode={resourceExecutionMode} disabled={Boolean(otp) || submitting} /> : null,
      changeBookingType: (resources) => {
        if (otp || submitting) return;
        setResourceBookingChoice({scopeKey:resourceBookingScopeKey,resources});
        setResourceSelectionError(""); setSelectedSlotStartAt('');
        setSelectedBundleServiceSlugs([]); setSelectedServiceSlug('');
      },
      getBundleItemQuantity, getBundleItemBounds, updateServiceQuantity,
      executionMode,
      changeExecutionMode: (value) => { setExecutionMode(value); setSelectedSlotStartAt(""); },
      resourceExecutionMode,
      changeResourceExecutionMode: (value) => { setResourceExecutionMode(value); setResourceSelectionError(""); setError(""); setSelectedSlotStartAt(""); },
      resourceSelectionCount,
      resourceSelectedServiceCount: resourceSelections.length,
      resourceVisitDurationMinutes, resourceScheduleSegments,
      bundleVisitDurationMinutes, selectedBundleServices,
      bookingDate, setBookingDate, slots:visibleSlots, slotsLoading, availabilityScope, slotsCurrentScope:slotsScopeRef.current===availabilityScope, selectedSlot,
      selectedSlotStartAt, setSelectedSlotStartAt, slotPickerLabel, slotIntervalLabel,
      accountContact,
      customerName, setCustomerName, customerEmail, setCustomerEmail,
      customerPhone, setCustomerPhone, notes, setNotes, payableAmountCents,
      otp, otpCode, setOtpCode, resendSecondsRemaining, resendOtpLabel, resendOtp,
      submitting, error, handleSubmit,
    });
  }
  // CUSTOMER PRESENTATION INJECTION END

  return (
    <Stack className="customer-account-page" gap="lg">
      <Button component={Link} leftSection={<IconArrowLeft size={16} />} to={`/vendors/${booking?.tenantSlug || tenantSlug}${booking?.locationSlug || selectedLocationSlug ? `?location=${encodeURIComponent(booking?.locationSlug || selectedLocationSlug)}` : ""}`} variant="subtle" w="fit-content">
        Back to vendor
      </Button>

      <Card className="finazze-auth-card customer-account-card" p="xl">
        <Stack gap="sm">
          <Text className="finazze-section-label">{"Booking request"}</Text>
          <Title order={1}>{booking?.reference || vendor?.name || ("Start a booking")}</Title>
          {booking ? (
            <Group gap="xs" wrap="wrap">
              <IconMapPin aria-hidden="true" size={18} />
              <Text fw={700}>Booked branch: {booking.locationName}</Text>
              <Text c="dimmed">· {booking.tenantName}</Text>
            </Group>
          ) : null}
          <Text c="dimmed">
            {booking
              ? "Continue the booking request on this page."
              : "Plan your visit by choosing a branch, services, visit length, and an available start time."}
          </Text>
        </Stack>
      </Card>

      <div className="booking-flow-layout">
        <Card className="finazze-auth-card customer-account-card booking-flow-main" p="xl">
          <Stack gap="lg">
            <Stepper
              active={currentFlowStep}
              className={`booking-flow-stepper ${"booking-flow-stepper--booking"}`}
              color="orange"
              size="sm"
            >
              <Stepper.Step
                label={"Plan Visit"}
                description={"Branch, services, and schedule"}
              >
                {booking ? (
                  <Stack gap="md">
                    <Badge color="teal" variant="light" w="fit-content">Booking submitted</Badge>
                    <Text c="dimmed" size="sm">Your service, schedule, and customer details were submitted.</Text>
                  </Stack>
                ) : (
                  <form onSubmit={handleSubmit}>
                    <Stack gap="md">
                      {!locationServices.length ? (
                        <Alert color="yellow">This vendor has not published bookable services yet.</Alert>
                      ) : null}

                      <Card className="booking-bundle-card booking-setup-section" withBorder radius="md" p="md">
                        <Stack gap="sm">
                          <div>
                            <Text fw={800}>1. Plan your visit</Text>
                            <Text c="dimmed" size="sm">Choose a branch, services, and visit length before selecting an available time.</Text>
                          </div>
                          <Select
                            data={locationOptions}
                            disabled={!locationOptions.length || Boolean(otp)}
                            label="Branch"
                            leftSection={<IconMapPin size={16} />}
                            onChange={(value) => {
                              setResourceCatalog(null);setSlots([]);setSelectedSlotStartAt("");
                              setSelectedLocationSlug(value || "");
                            }}
                            required
                            value={selectedLocationSlug}
                          />
                          {showBookingTypeTabs?<SegmentedControl aria-label="Booking type" disabled={Boolean(otp)} value={effectiveResourceBooking?'resources':'ordinary'} data={[{label:'Services',value:'resources'},{label:'Other services',value:'ordinary'}]} onChange={value=>{setResourceSelectionError("");setResourceBookingChoice({scopeKey:resourceBookingScopeKey,resources:value==='resources'});setSelectedSlotStartAt('');setSelectedBundleServiceSlugs([]);setSelectedServiceSlug('');}}/>:null}
                          {resourceMode?<BookingSelectionEditorV4 catalog={resourceCatalog!} value={resourceSelections} onChange={changeResourceSelections} executionMode={resourceExecutionMode} disabled={Boolean(otp)}/>:<>
                          <div>
                            <Text fw={600} size="sm">Services</Text>
                            <Text c="dimmed" size="sm">Choose one service, or combine services for the same visit.</Text>
                          </div>
                          <Checkbox.Group
                            onChange={(values) => {
                              if (!values.length) return;
                              setSelectedBundleServiceSlugs(values);
                              setSelectedServiceSlug(values[0]);
                              setSelectedSlotStartAt("");
                            }}
                            value={selectedBundleServiceSlugs}
                          >
                            <SimpleGrid cols={{ base: 1, md: 2 }} spacing="xs">
                              {(locationServices).filter(service=>!resourceCatalog?.enabled||!resourceCatalog.resourceServiceSlugs?.includes(service.slug)).map((service) => {
                                const isSelected = selectedBundleServiceSlugs.includes(service.slug);
                                const quantityLabel = getBookingQuantityLabel(service);
                                const quantity = getBundleItemQuantity(service);
                                const bounds = getBundleItemBounds(service);

                                return (
                                  <Stack className="booking-bundle-option" gap="xs" key={service.slug}>
                                    <Checkbox
                                      description={`${formatDuration(service.durationMinutes * quantity)} · ${formatPaymentAmount(getServiceLineAmountCents(service, quantity), service.currency)}`}
                                      disabled={Boolean(otp)}
                                      label={service.name}
                                      value={service.slug}
                                    />
                                    {service.allowBookingQuantity ? (
                                      <Stack gap={4} pl={28} pr="xs">
                                        <Group justify="space-between" gap="xs">
                                          <Text c="dimmed" size="xs">{quantityLabel}</Text>
                                          <Badge color="orange" size="sm" variant="light">
                                            {formatBookingQuantityValue(quantity, quantityLabel)}
                                          </Badge>
                                        </Group>
                                        {bounds.min === bounds.max ? <Text size="xs" c="dimmed">Fixed at {formatBookingQuantityValue(bounds.min, quantityLabel)}.</Text> : <Slider
                                          aria-label={`${service.name} ${quantityLabel}`}
                                          className="booking-value-slider"
                                          disabled={Boolean(otp) || !isSelected}
                                          label={(value) => formatBookingQuantityValue(value, quantityLabel)}
                                          max={bounds.max}
                                          min={bounds.min}
                                          onChange={(value) => updateServiceQuantity(service, value)}
                                          step={1}
                                          value={quantity}
                                        />}
                                      </Stack>
                                    ) : null}
                                  </Stack>
                                );
                              })}
                            </SimpleGrid>
                          </Checkbox.Group>
                          <Text c="dimmed" size="sm">Choose duration units within each service’s limits. Available times follow the selected date’s branch hours.</Text>
                          {selectedBundleServices.length > 1 ? (
                            <Stack gap={4}>
                              <SegmentedControl
                                data={[{ label: "Together", value: "parallel" }, { label: "Back-to-back", value: "sequential" }]}
                                disabled={Boolean(otp)}
                                onChange={(value) => {
                                  setExecutionMode(value as "parallel" | "sequential");
                                  setSelectedSlotStartAt("");
                                }}
                                value={executionMode}
                              />
                              {shouldSynchronizeTogetherQuantities ? (
                                <Text c="teal" size="sm">Matching service durations are linked while this visit is together.</Text>
                              ) : null}
                            </Stack>
                          ) : null}
                          <Alert color="teal" variant="light">
                            {selectedBundleServices.length > 1
                              ? `${executionMode === "parallel" ? "Together" : "Back-to-back"} visit: ${formatDuration(bundleVisitDurationMinutes)}.`
                              : "One service selected — choose a date and available start time next."}
                          </Alert>
                          <Text fw={700} size="sm">
                            Bundle total: {selectedBundleServices.length
                              ? formatPaymentAmount(payableAmountCents, selectedBundleServices[0]?.currency || "PHP")
                              : "Choose at least one service"}
                          </Text>
                          </>}
                        </Stack>
                      </Card>

                      {selectedSlotStartAt&&!selectedSlot&&!slotsLoading?<Alert color="yellow">Your selected time is no longer available. Your service choices are kept. Please choose another start time.</Alert>:null}
                      {catalogError&&resourceCatalog?<Alert color="yellow">The service list could not be updated. Showing the last available details. <Button variant="subtle" onClick={()=>setCatalogRetry(value=>value+1)}>Try again</Button></Alert>:null}
                      {slotsError?<Alert color="yellow">{slotsNeedCatalogRefresh ? "Service details changed. Update services and available times." : "Available times could not be updated. Recheck before booking."} <Button variant="subtle" onClick={()=>{
                        if(slotsNeedCatalogRefresh)setCatalogRetry(value=>value+1);
                        else setSlotsRetry(value=>value+1);
                      }}>Try again</Button></Alert>:null}
                      <DatePickerInput
                        className="booking-schedule-field booking-schedule-field--date"
                        clearable={false}
                        disabled={Boolean(otp)}
                        label="2. Choose a date"
                        leftSection={<IconCalendar size={16} />}
                        minDate={new Date()}
                        onChange={(value) => setBookingDate(value || "")}
                        date={calendarMonth || bookingDate}
                        onDateChange={(value: string) => setCalendarMonth(value ? new Date(value) : null)}
                        required
                        value={bookingDate}
                      />
                      <Card className="booking-schedule-field booking-time-slot-picker" p="md">
                        <Stack gap="sm">
                          <Group justify="space-between" align="flex-start" gap="sm">
                            <div>
                              <Text fw={800}>{slotPickerLabel} <Text component="span" c="red">*</Text></Text>
                              <Text c="dimmed" size="sm">
                                {slotsLoading ? "Loading available times..." : slotIntervalLabel}
                              </Text>
                            </div>
                            {selectedSlot ? <Badge color="teal" variant="light">Selected</Badge> : null}
                          </Group>
                          {slotsLoading && <Text c="dimmed" size="sm">Loading available times...</Text>}
                          {!slotsLoading && visibleSlots.length > 0 && (
                            <div aria-label="Available start times" role="radiogroup">
                              <Carousel
                                className="booking-time-slot-carousel"
                                controlSize={32}
                                emblaOptions={{ align: "start" }}
                                slideGap="sm"
                                slideSize={{ base: "100%", sm: "25%" }}
                                withControls={slotCarouselGroups.length > 1}
                              >
                                {slotCarouselGroups.map((slotGroup) => (
                                  <Carousel.Slide key={slotGroup.map((slot) => String(slot.startAt)).join("-")}>
                                    <Stack className="booking-time-slot-carousel-slide" gap="sm">
                                      {slotGroup.map((slot) => {
                                        const isSelected = toTimestamp(slot.startAt) === toTimestamp(selectedSlotStartAt);
                                        const unavailableReason = slot.disabledReason === "capacity_full"
                                          ? `Unavailable — ${unavailableSlotResourceLabel} is booked`
                                          : "Unavailable — this time cannot accommodate the selected visit";

                                        return (
                                      <button
                                        aria-checked={isSelected}
                                        className="booking-time-slot"
                                        data-selected={isSelected}
                                        disabled={Boolean(otp) || !slot.isAvailable}
                                        key={String(slot.startAt)}
                                        onClick={() => setSelectedSlotStartAt(String(slot.startAt))}
                                        role="radio"
                                        type="button"
                                      >
                                        <span className="booking-time-slot__time">{format(slot.startAt, "h:mm a")}</span>
                                        <span className="booking-time-slot__availability">
                                          {slot.isAvailable
                                            ? `Ends ${format(slot.endAt, "h:mm a")} · ${slot.remainingCapacity} left`
                                            : unavailableReason}
                                        </span>
                                      </button>
                                        );
                                      })}
                                    </Stack>
                                  </Carousel.Slide>
                                ))}
                              </Carousel>
                            </div>
                          )}
                          {!slotsLoading && visibleSlots.length === 0 && <Alert color="yellow">No available slots for this date.</Alert>}
                          {selectedSlot ? (
                            <Card className="booking-time-slot-summary" p="sm" withBorder>
                              <Text c="dimmed" size="xs">Selected slot</Text>
                              <Text fw={800}>
                                {formatBookingScheduleDate(selectedSlot.startAt)} · {formatBookingScheduleTimeRange(selectedSlot.startAt, selectedSlot.endAt)}
                              </Text>
                            </Card>
                          ) : null}
                        </Stack>
                      </Card>

                      {null}

                      {null}

                      {(
                        <Stack className="booking-customer-section" gap="md">
                          <div>
                            <Text fw={800}>4. Add your contact details</Text>
                            <Text c="dimmed" size="sm">We&apos;ll use these details to verify and manage your booking.</Text>
                          </div>
                          <TextInput
                            disabled={Boolean(otp)}
                            label="Name"
                            onChange={(event) => setCustomerName(event.currentTarget.value)}
                            required
                            value={customerName}
                          />
                          <TextInput
                            disabled={Boolean(otp)}
                            label="Email"
                            onChange={(event) => setCustomerEmail(event.currentTarget.value)}
                            type="email"
                            value={customerEmail}
                          />
                          <PhilippineMobileInput
                            disabled={Boolean(otp)}
                            label="Mobile number"
                            value={customerPhone}
                            onChange={(nextValue) => setCustomerPhone(nextValue)}
                          />
                          <Textarea
                            disabled={Boolean(otp)}
                            label="Notes"
                            minRows={3}
                            onChange={(event) => setNotes(event.currentTarget.value)}
                            value={notes}
                          />

                        </Stack>
                      )}

                      {null}

                      <Stack className="booking-flow-actions" gap="sm">
                        {(
                          <Accordion className="booking-campaign-summary">
                            <Accordion.Item value="booking-summary">
                              <Accordion.Control>
                                <Group justify="space-between" gap="sm" wrap="nowrap">
                                  <Text fw={800}>Booking summary</Text>
                                  <Badge color="teal" variant="light">
                                    {resourceMode?"Amount confirmed by vendor":formatPaymentAmount(payableAmountCents, selectedService?.currency || "PHP")}
                                  </Badge>
                                </Group>
                              </Accordion.Control>
                              <Accordion.Panel>
                                <Stack gap="sm">
                                  <Group className="booking-campaign-summary-row" justify="space-between" gap="sm" wrap="nowrap">
                                    <Text c="dimmed" size="sm">Visit</Text>
                                    <Text fw={600} size="sm" ta="right">
                                      {selectedSlot
                                        ? `${formatBookingScheduleDate(selectedSlot.startAt)} · ${formatBookingScheduleTimeRange(selectedSlot.startAt, selectedSlot.endAt)}`
                                        : bookingDate
                                          ? `${formatBookingScheduleDate(bookingDate)} · Choose a start time`
                                          : "Choose a date and time"}
                                    </Text>
                                  </Group>
                                  <Stack className="booking-campaign-summary-row" gap={4}>
                                    <Text c="dimmed" size="sm">Services</Text>
                                    {selectedBundleServices.length ? selectedBundleServices.map((service) => (
                                      <Group justify="space-between" key={service.slug} wrap="nowrap">
                                        <Text size="sm">{service.name}{resourceMode?"":` · ${formatDuration(service.durationMinutes * getBundleItemQuantity(service))}`}</Text>
                                        <Text fw={600} size="sm">{resourceMode?"Amount confirmed by vendor":formatPaymentAmount(getServiceLineAmountCents(service, getBundleItemQuantity(service)), service.currency)}</Text>
                                      </Group>
                                    )) : <Text size="sm">Choose at least one service</Text>}
                                  </Stack>
                                  <Group className="booking-campaign-summary-row" justify="space-between" gap="sm" wrap="nowrap">
                                    <Text c="dimmed" size="sm">Contact</Text>
                                    <Text fw={600} size="sm" ta="right">
                                      {customerName || "Add your name"}
                                    </Text>
                                  </Group>
                                  <Group justify="space-between" gap="sm" wrap="nowrap">
                                    <Text c="dimmed" size="sm">Total</Text>
                                    <Text fw={700} size="sm" ta="right">
                                      {resourceMode?"Amount confirmed by vendor":formatPaymentAmount(payableAmountCents, selectedService?.currency || "PHP")}
                                    </Text>
                                  </Group>
                                </Stack>
                              </Accordion.Panel>
                            </Accordion.Item>
                          </Accordion>
                        )}
                        <Divider />
                        <Group justify="space-between" align="flex-end">
                        <Button
                          className="booking-campaign-submit customer-primary-action"
                          color="dark"
                          disabled={
                            submitting ||
                            Boolean(slotsError) ||
                            !vendor?.services.length ||
                            !selectedSlot ||
                            ((!selectedBundleServices.length)) ||
                            ((false))
                          }
                          h={56}
                          size="lg"
                          type="submit"
                        >
                          {submitting ? "Processing..." : "Send verification code"}
                        </Button>
                      </Group>
                      </Stack>
                    </Stack>
                  </form>
                )}
              </Stepper.Step>

              {[
              <Stepper.Step key="verify-otp" label="Verify contact" description="Confirm your OTP">
                {otp ? (
                  <form onSubmit={handleSubmit}>
                    <Stack gap="sm">
                      <Text c="dimmed" size="sm">
                        Sent by {otp.deliveryChannel} to {otp.deliveryTarget}.
                      </Text>
                      <OtpInputField
                        label="Email verification code"
                        value={otpCode}
                        onChange={setOtpCode}
                        onVerify={() => handleSubmit()}
                        verificationKey={otp.otpId}
                        disabled={submitting}
                      />
                      <Group className="customer-action-row booking-step-action" justify="space-between">
                        <Button
                          disabled={submitting || resendSecondsRemaining > 0}
                          onClick={resendOtp}
                          variant="subtle"
                          w="fit-content"
                        >
                          {resendOtpLabel}
                        </Button>
                        <Button
                          className="customer-primary-action"
                          color="dark"
                          disabled={submitting || otpCode.length !== 6}
                          size="lg"
                          type="submit"
                        >
                          {submitting ? "Processing..." : "Verify and submit booking"}
                        </Button>
                      </Group>
                    </Stack>
                  </form>
                ) : (
                  <Text c="dimmed" size="sm">Complete service selection first.</Text>
                )}
              </Stepper.Step>,
              requiresPaymentProof ? (
                <Stepper.Step key="payment-proof" label="Payment proof" description="Upload receipt">
                  {booking?.paymentProof ? (
                    <Stack gap="sm">
                      <Badge color="teal" variant="light" w="fit-content">Payment proof submitted</Badge>
                      <Text c="dimmed" size="sm">Your receipt is ready for vendor review.</Text>
                    </Stack>
                  ) : booking ? (
                    <Stack gap="md">
                      {manualPaymentDestination ? (
                        <Card className="group-funded-payment-card" withBorder padding="md" radius="md">
                          <div className="group-funded-payment-layout">
                            <div className="group-funded-payment-visual">
                              {manualPaymentDestination.methodLabel === "Bank Transfer" ? (
                                <Stack align="center" className="group-funded-bank-payment-icon" gap="sm" justify="center">
                                  <ThemeIcon color="blue" radius="xl" size={88} variant="light"><IconBuildingBank size={48} /></ThemeIcon>
                                  <Text fw={800}>Bank transfer</Text>
                                </Stack>
                              ) : (
                                <Image alt={`${manualPaymentDestination.methodLabel} payment QR`} className="group-funded-payment-image" fit="contain" src={manualPaymentDestination.qrImageUrl} />
                              )}
                            </div>
                            <Stack className="group-funded-payment-fields" gap="md">
                              <div>
                                <Text c="dimmed" size="xs">Payment destination</Text>
                                <Text fw={800}>{manualPaymentDestination.methodLabel}</Text>
                                {manualPaymentDestination.bankName ? <Text>{manualPaymentDestination.bankName}</Text> : null}
                                <Text>{manualPaymentDestination.accountDisplayName}</Text>
                                {manualPaymentDestination.accountIdentifierDisplay ? <Text c="dimmed" size="sm">{manualPaymentDestination.accountIdentifierDisplay}</Text> : null}
                                {manualPaymentDestination.methodLabel !== "Bank Transfer" ? <Text c="dimmed" mt={6} size="sm">Scan the QR, pay the exact amount, then submit your proof.</Text> : null}
                              </div>
                              <Text fw={800}>
                                {manualPaymentDestination.amountCents === null ? 'Amount confirmed by the vendor. Please confirm the amount before paying.' : `Total payable: ${formatPaymentAmount(manualPaymentDestination.amountCents, manualPaymentDestination.currency)}`}
                              </Text>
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
                              <div className="booking-step-action">
                                <Button
                                  className="group-funded-submit-button"
                                  color="dark"
                                  disabled={!paymentReference.trim() || !paymentProofFile}
                                  loading={proofSubmitting}
                                  onClick={handleSubmitPaymentProof}
                                  size="lg"
                                >
                                  Submit payment proof
                                </Button>
                              </div>
                            </Stack>
                          </div>
                        </Card>
                      ) : (
                        <Alert color="yellow" variant="light">
                          The vendor payment QR is not available yet. Contact the vendor before sending payment.
                        </Alert>
                      )}
                    </Stack>
                  ) : (
                    <Text c="dimmed" size="sm">Submit the booking before uploading proof.</Text>
                  )}
                </Stepper.Step>
              ) : null,

              <Stepper.Step
                key="vendor-verification"
                color={vendorDecision?.color}
                completedIcon={vendorDecision?.status === "failed" ? vendorDecision.icon : undefined}
                label="Vendor confirmation"
                description="Await vendor review"
              >
                {booking ? (
                  <Stack gap="md">
                    {vendorDecision ? (
                      <Alert color={vendorDecision.color} title={vendorDecision.title} variant="light">
                        {vendorDecision.message}
                      </Alert>
                    ) : (
                      <Text c="dimmed" size="sm">
                        Your booking is waiting for vendor verification. This page will refresh the booking status while it remains open.
                      </Text>
                    )}
                    <Group gap="xl" align="flex-start">
                      <Stack gap={2}>
                        <Text fw={700}>Vendor</Text>
                        <Text c="dimmed">{booking.tenantName}</Text>
                      </Stack>
                      <Stack gap={2}>
                        <Text fw={700}>Service</Text>
                        <Text c="dimmed">{booking.serviceName}</Text>
                        <Text c="dimmed" size="sm">Quantity {booking.bookingQuantity}</Text>
                      </Stack>
                      <Stack gap={2}>
                        <Text fw={700}>Schedule</Text>
                        <Text c="dimmed">{formatBookingScheduleDate(booking.scheduledStartAt)}</Text>
                        <Text c="dimmed" size="sm">
                          {formatBookingScheduleTimeRange(booking.scheduledStartAt, booking.scheduledEndAt)}
                        </Text>
                      </Stack>
                      <Stack gap={2}>
                        <Text fw={700}>Status</Text>
                        <Badge color={vendorDecision?.color || "yellow"} variant="light">
                          {booking.status}
                        </Badge>
                      </Stack>
                    </Group>
                    <Button component={Link} to={`/vendors/${booking.tenantSlug}?location=${encodeURIComponent(booking.locationSlug)}`} variant="light" w="fit-content">
                      Back to vendor profile
                    </Button>
                  </Stack>
                ) : (
                  <Text c="dimmed" size="sm">Submit the booking request first.</Text>
                )}
              </Stepper.Step>
                ]}
              <Stepper.Completed>
                {vendorDecision ? (
                  <Stack gap="md">
                    <Alert color={vendorDecision.color} title={vendorDecision.title} variant="light">
                      {vendorDecision.message}
                    </Alert>
                    {vendorDecision.status === "success" && booking ? (
                      <div className="booking-step-action">
                        <Button className="booking-completion-action" component={Link} color="dark" to={`/account/bookings/${booking.id}`} w="fit-content">
                          View booking details
                        </Button>
                      </div>
                    ) : null}
                  </Stack>
                ) : (
                  <Text c="dimmed" size="sm">Waiting for the vendor to finish reviewing your booking.</Text>
                )}
              </Stepper.Completed>
            </Stepper>
          </Stack>
        </Card>
      </div>
    </Stack>
  );
}

import type manualSubscriptionPayments from "./manualSubscriptionPayments.json";
import type { BookingServiceSelectionV4, BookingSelectionDisplayV4 } from "./bookingSelectionV4";
export type OAuthProviderId = "google" | "facebook" | "apple";
export type AuthIntent = "login" | "register_customer" | "register_vendor";
export type UserRole = "customer" | "vendor" | "platform_admin";
export type TenantRole = "owner" | "admin" | "staff";
export type JoinChannel = "online" | "qr" | "vendor";
export type TicketStatus =
  | "waiting"
  | "pending_carry_over"
  | "called"
  | "served"
  | "skipped"
  | "cancelled"
  | "unserved"
  | "expired";
export type QueuePriorityBand = "carry_over" | "recovery" | "checked_in_booking" | "normal";
export type SubscriptionPlanSlug = "free" | "economical" | "pro" | "enterprise";
export type PaidSubscriptionPlanSlug = Exclude<SubscriptionPlanSlug, "free">;
export type SubscriptionStatus = "active" | "unpaid" | "past_due" | "suspended" | "canceled" | "expired";
export type BillingInterval = "monthly" | "annual" | "custom";
export type SubscriptionBillingMode = "manual" | "automatic" | "legacy";
export type ManualSubscriptionPaymentMethod = keyof typeof manualSubscriptionPayments;
export type SubscriptionPaymentMethod = ManualSubscriptionPaymentMethod | "card" | "maya";
export type SmsBundleType = "none" | "fixed" | "custom";
export type SupportLevel = "self_serve" | "standard" | "sla";
export type HistoryExportRange = "today" | "week" | "month" | "quarter" | "year";
export type PlanFeatureKey = "queue" | "resourceQueue" | "workflowQueue" | "branding" | "discovery" | "booking" | "campaigns";
export type AllowanceResourceKey = "queueTickets" | "queueEmailJourneys" | "serviceBookings";
export type ActiveAllowanceResourceKey = Exclude<AllowanceResourceKey, "queueEmailJourneys">;
export type EntitlementValueSource = "plan" | "override" | "restriction";

export interface SubscriptionEntitlements {
  resourceQueueAccess?: boolean;
  workflowQueueAccess?: boolean;
  locations: number;
  counters: number;
  staffSeats: number;
  monthlyTickets: number;
  /** @deprecated Retained only for historical snapshots; no email quota is enforced. */
  monthlyTransactionalEmails?: number | null;
  monthlyQueueEmailJourneys?: number;
  monthlyServiceBookings?: number;
  historyDays: number;
  historyLabel: string;
  emailAlerts: boolean;
  smsAllowance: number;
  smsBundleType: SmsBundleType;
  qrJoinPage: boolean;
  publicQueueBoard: boolean;
  basicDashboard: boolean;
  queueSettings: boolean;
  brandedQueuePages: boolean;
  analytics: boolean;
  csvExport: boolean;
  pdfExport: boolean;
  allowedHistoryExportRanges: HistoryExportRange[];
  advancedRoles: boolean;
  slaSupport: boolean;
  supportLevel: SupportLevel;
  customDomain: boolean;
  sso: boolean;
  queueSystemAccess?: boolean;
  publicFacingBranding?: boolean;
  marketplaceDiscovery?: boolean;
  serviceBookingAccess?: boolean;
  groupFundedCampaignAccess?: boolean;
}

export interface SubscriptionPlan {
  slug: SubscriptionPlanSlug;
  name: string;
  price: {
    currency: "PHP";
    monthlyAmountCents: number;
    monthlyDisplay: string;
    annualAmountCents: number;
    annualDisplay: string;
  };
  bestFor: string;
  checkoutEnabled: boolean;
  entitlements: SubscriptionEntitlements;
  included: string[];
  sortOrder?: number;
  policyRevision?: number;
  features?: Record<Exclude<PlanFeatureKey, "resourceQueue" | "workflowQueue">, boolean> & Partial<Record<"resourceQueue" | "workflowQueue", boolean>>;
  allowances?: Record<ActiveAllowanceResourceKey, number> & Partial<Record<"queueEmailJourneys", number>>;
}

export interface BillingAddOn {
  slug: string;
  name: string;
  priceDisplay: string;
}

export interface TenantSubscriptionSummary {
  id: string;
  planSlug: SubscriptionPlanSlug;
  planName: string;
  status: SubscriptionStatus;
  provider: string;
  billingMode?: SubscriptionBillingMode;
  paymentMethod?: SubscriptionPaymentMethod | null;
  billingInterval: BillingInterval;
  currentPeriodStart: string | Date | null;
  currentPeriodEnd: string | Date | null;
  entitlements: SubscriptionEntitlements;
}

export interface BillingOverviewResponse {
  plans: SubscriptionPlan[];
  addOns: BillingAddOn[];
  subscription: TenantSubscriptionSummary | null;
}

export interface CreateCheckoutRequest {
  planSlug: PaidSubscriptionPlanSlug;
  billingInterval: Extract<BillingInterval, "monthly" | "annual">;
  billingMode?: Exclude<SubscriptionBillingMode, "legacy">;
  paymentMethod?: SubscriptionPaymentMethod;
}

export interface CheckoutSessionResponse {
  checkoutSession: {
    id: string;
    provider: string;
    providerCheckoutSessionId: string;
    checkoutUrl: string;
    status: string;
    planSlug: SubscriptionPlanSlug;
    billingInterval: BillingInterval;
    billingMode?: SubscriptionBillingMode;
    paymentMethod?: SubscriptionPaymentMethod | null;
    amountCents: number;
    currency: "PHP";
  };
}

export interface CheckoutSyncResponse {
  synced: boolean;
  paid: boolean;
  subscription?: TenantSubscriptionSummary | null;
  billing: BillingOverviewResponse;
}

export interface QueueFeeSetting {
  planSlug: SubscriptionPlanSlug;
  enabled: boolean;
  amountCents: number;
  currency: "PHP";
  updatedAt: string | Date;
}

export interface QueueFeeSummary {
  enabled: boolean;
  amountCents: number;
  currency: "PHP";
  displayAmount: string;
  planSlug: SubscriptionPlanSlug;
}

export interface TenantMembershipSummary {
  id: string;
  name: string;
  slug: string;
  role: TenantRole;
  isActive?: boolean;
}

export interface UserSummary {
  id: string;
  name: string;
  displayName: string;
  avatarUrl?: string;
  username: string | null;
  email: string | null;
  phone: string | null;
  roles: UserRole[];
  emailVerified: boolean;
  hasPassword: boolean;
  mfaEnabled?: boolean;
  totpMfaEnabled?: boolean;
  emailMfaEnabled?: boolean;
  mfaRequired?: boolean;
  oauthProviders: OAuthProviderId[];
  lastLoginProvider: string | null;
  tenants: TenantMembershipSummary[];
}

export interface OAuthProviderAvailability {
  google: boolean;
  facebook: boolean;
  apple: boolean;
}

export interface PasswordResetRequest {
  email: string;
  next?: string;
}

export interface PasswordResetConfirmRequest {
  token: string;
  newPassword: string;
}

export interface PasswordChangeRequest {
  currentPassword: string;
  newPassword: string;
}

export interface AuthActionResponse {
  success: boolean;
  message: string;
}

export interface TenantSummary {
  id: string;
  name: string;
  slug: string;
  queuePrefix: string;
  averageServiceMinutes: number;
  notificationThreshold: number;
  autoPauseEnabled: boolean;
  autoPauseThreshold: number | null;
  autoResumeEnabled: boolean;
  autoResumeVacancyPercent: number | null;
  contactEmail: string;
  contactPhone: string;
  publicProfileDisplayName?: string;
  publicProfileDescription?: string;
  publicProfileCategory: string;
  businessCategoryId?: string | null;
  joinUrl: string;
  monitorUrl: string;
  isActive: boolean;
  queueFee: QueueFeeSummary;
}

export interface StoreHourSummary {
  weekday: number;
  opensAt: string;
  closesAt: string;
  isClosed: boolean;
}

export interface StoreOpenStatus {
  isOpen: boolean;
  timezone: string;
  summary: string;
  today: StoreHourSummary | null;
  todayHours?: StoreHourSummary[];
  nextOpenAt: string | Date | null;
}

export interface StoreLocationSummary {
  id: string;
  tenantId: string;
  queueJoinId?: string;
  name: string;
  slug: string;
  imageUrl: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
  contactEmail: string;
  contactPhone: string;
  timezone: string;
  paymentMethodLabel: string;
  paymentBankName: string;
  paymentAccountDisplayName: string;
  paymentAccountIdentifierDisplay: string;
  paymentQrImageUrl: string;
  paymentQrActive: boolean;
  queueLifecycleMode?: "legacy" | "shadow" | "enforced";
  queueType?: "simple" | "resource" | "workflow";
  customerSelfCheckInEnabled?: boolean;
  serviceTimingEnabled?: boolean;
  isPrimary: boolean;
  isActive: boolean;
  joinUrl: string;
  qrJoinUrl?: string;
  monitorUrl: string;
  openStatus: StoreOpenStatus;
  hours: StoreHourSummary[];
}

export type StoreLocationWithHours = StoreLocationSummary;

export interface StoreLocationsResponse {
  locations: StoreLocationWithHours[];
  activeLocationLimit: number;
  defaultTimezone: string;
}

export type BookingCapacityScope = "service" | "location";

export interface VendorServiceSummary {
  id: string;
  tenantId: string;
  name: string;
  slug: string;
  description: string;
  durationMinutes: number;
  imageUrl: string;
  allowBookingQuantity: boolean;
  bookingQuantityLabel: string;
  bookingQuantityMin?: number;
  bookingQuantityMax?: number;
  manualPaymentRequired: boolean;
  bookingCapacityScope: BookingCapacityScope;
  priceAmountCents: number;
  pricingBasis?: VendorServicePricingBasis;
  currency: "PHP";
  priceDisplay: string;
  isActive: boolean;
  sortOrder: number;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export type VendorServicePricingBasis = "flat_per_booking" | "per_selected_resource_duration_unit";

export interface LocationServiceSummary {
  id: string;
  tenantId: string;
  locationId: string;
  serviceId: string;
  capacity: number;
  isActive: boolean;
  sortOrder: number;
  priceAmountCents: number | null;
  priceDisplay: string | null;
  groupFunded?: GroupFundedLocationServiceSettings;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface GroupFundedLocationServiceSettings {
  enabled: boolean;
  minRequiredContributors: number | null;
  maxRequiredContributors: number | null;
  defaultRequiredContributors: number | null;
  minContributionAmountCents: number | null;
  maxContributionAmountCents: number | null;
  minDeadlineHours: number | null;
  maxDeadlineDays: number | null;
  allowPublicCampaigns: boolean;
}

export interface VendorServicesResponse {
  services: VendorServiceSummary[];
}

export interface SaveVendorServiceRequest {
  name: string;
  slug?: string;
  imageUrl?: string;
  description?: string;
  durationMinutes: number;
  allowBookingQuantity?: boolean;
  bookingQuantityLabel?: string;
  bookingQuantityMin?: number;
  bookingQuantityMax?: number;
  manualPaymentRequired?: boolean;
  bookingCapacityScope?: BookingCapacityScope;
  priceAmountCents: number;
  pricingBasis?: VendorServicePricingBasis;
  priceDisplay?: string;
  isActive?: boolean;
  sortOrder?: number;
  locationServices?: Array<{
    locationSlug: string;
    capacity: number;
    isActive?: boolean;
    sortOrder?: number;
    priceAmountCents?: number | null;
    priceDisplay?: string | null;
    groupFunded?: GroupFundedLocationServiceSettings;
  }>;
}

export interface VendorServiceResponse {
  service: VendorServiceSummary;
}

export interface LocationServicesResponse {
  locationServices: LocationServiceSummary[];
}

export interface VendorAvailabilityBlockSummary {
  id: string;
  tenantId: string;
  locationId: string;
  serviceId: string | null;
  weekday: number;
  startsAt: string;
  endsAt: string;
  endsNextDay: boolean;
  capacity: number;
  isActive: boolean;
  notes: string;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface VendorAvailabilityExceptionSummary {
  id: string;
  tenantId: string;
  locationId: string;
  serviceId: string | null;
  exceptionDate: string | Date;
  startsAt: string;
  endsAt: string;
  isAvailable: boolean;
  capacity: number | null;
  reason: string;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface VendorAvailabilityResponse {
  blocks: VendorAvailabilityBlockSummary[];
  exceptions: VendorAvailabilityExceptionSummary[];
  summary?: {
    sharedBlocks: number;
    serviceSpecificBlocks: number;
    sharedExceptions: number;
    serviceSpecificExceptions: number;
    hasSharedLocationCapacity: boolean;
    hasServiceSpecificCapacity: boolean;
  };
}

export interface SaveVendorAvailabilityBlockRequest {
  locationSlug?: string;
  serviceSlug?: string;
  weekday: number;
  startsAt: string;
  endsAt: string;
  endsNextDay?: boolean;
  capacity: number;
  isActive?: boolean;
  notes?: string;
}

export interface SaveVendorAvailabilityExceptionRequest {
  locationSlug?: string;
  serviceSlug?: string;
  exceptionDate: string;
  startsAt?: string;
  endsAt?: string;
  isAvailable: boolean;
  capacity?: number | null;
  reason?: string;
}

export interface VendorAvailabilityBlockResponse {
  block: VendorAvailabilityBlockSummary;
}

export interface VendorAvailabilityExceptionResponse {
  exception: VendorAvailabilityExceptionSummary;
}

export type BookingStatus =
  | "pending"
  | "confirmed"
  | "rescheduled"
  | "completed"
  | "canceled"
  | "disputed"
  | "reviewed"
  | "unfulfilled"
  | "missed";
export type BookingPaymentStatus = "unpaid" | "pending" | "paid" | "failed" | "refunded";
export type BookingContactVerificationChannel = "email" | "sms";

export interface LinkedQueueTicketSummary {
  id: string;
  ticketNumber: string;
  lookupCode: string;
  status: TicketStatus;
}

export interface BookingPaymentProofSummary {
  fileName: string;
  contentType: string;
  sizeBytes: number | null;
  uploadedAt: string | Date | null;
}

export interface BookingManualPaymentDestination {
  methodLabel: string;
  bankName?: string;
  accountDisplayName: string;
  accountIdentifierDisplay: string;
  qrImageUrl?: string;
  amountCents: number | null;
  amountPendingConfirmation?: boolean;
  currency: "PHP";
  unitPriceDisplay: string;
}

export type BookingPaymentSource = "standard" | "group_funded";

export interface BookingGroupFundedCampaignSummary {
  id: string | null;
  publicToken: string;
  organizerDisplayName?: string;
  campaignStatus: GroupFundedCampaignStatus;
  visibility: "private_link" | "public";
  campaignTitle: string;
  description: string;
  fundingDeadlineAt: string | Date;
  currency: "PHP";
  targetAmountCents: number;
  requiredContributionAmountCents: number;
  roundingAdjustmentCents?: number;
  requiredContributors: number;
  paidParticipantCount: number;
  fundedAmountCents: number;
  fundedAt: string | Date | null;
  confirmedAt: string | Date | null;
  bundleItems?: GroupFundedBundleItemSummary[];
  contributions?: Array<{
    id: string;
    contributorDisplayName: string;
    amountCents: number;
    currency: "PHP";
    contributionStatus: GroupFundedContributionStatus;
    submittedAt: string | Date | null;
    verifiedAt: string | Date | null;
    rejectedAt: string | Date | null;
    rejectionReason: string;
    refundStatus: GroupFundedRefundStatus | null;
  }>;
}

export interface CustomerBookingSummary {
  selectionContractVersion?: 1 | 4;
  resourceSelection?: BookingSelectionDisplayV4 | null;
  id: string;
  reference: string;
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  locationId: string;
  locationName: string;
  locationSlug: string;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  serviceManualPaymentRequired: boolean;
  servicePriceAmountCents: number;
  serviceCurrency: "PHP";
  servicePriceDisplay: string;
  bundleItems?: BookingBundleItemSummary[];
  executionMode: "parallel" | "sequential";
  bookingQuantity: number;
  scheduledStartAt: string | Date;
  scheduledEndAt: string | Date;
  status: BookingStatus;
  notes: string;
  paymentReference: string;
  paymentStatus: BookingPaymentStatus;
  groupFundedBookingId: string | null;
  bookingPaymentSource: BookingPaymentSource;

  organizerCampaign?: { id: string; status: OrganizerCampaignStatus } | null;
  organizerCampaignOptIn?: boolean;
  groupFundedCampaign: BookingGroupFundedCampaignSummary | null;
  manualPaymentDestination: BookingManualPaymentDestination | null;
  paymentProof: BookingPaymentProofSummary | null;
  paymentVerifiedAt: string | Date | null;
  paymentRejectedAt: string | Date | null;
  paymentRejectionReason: string;
  pendingExpiresAt: string | Date | null;
  expiredAt: string | Date | null;
  expirationReason: string;
  fulfillmentOutcomeReason?: string;
  refundEligible?: boolean;
  fulfillmentResolvedAt?: string | Date | null;
  notifyByEmail: boolean;
  notifyBySms: boolean;
  smsAlertFeePaymentId: string;
  contactVerifiedAt: string | Date | null;
  contactVerificationChannel: BookingContactVerificationChannel | null;
  linkedTicket: LinkedQueueTicketSummary | null;
  checkedInAt: string | Date | null;
  customerSelfCheckInEnabled?: boolean;
  noShowAt: string | Date | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface CustomerBookingsResponse {
  bookings: CustomerBookingSummary[];
  pagination?: PaginationMetadata;
}

export interface CreateCustomerBookingRequest {
  selectionContractVersion?: 4;
  catalogVersion?: string;
  serviceSelections?: BookingServiceSelectionV4[];
  requestKey?: string;
  tenantSlug: string;
  locationSlug: string;
  serviceSlug: string;
  scheduledStartAt: string;
  bookingQuantity?: number;
  executionMode?: "parallel" | "sequential";
  bundleItems?: Array<{
    serviceSlug: string;
    bookingQuantity?: number;
  }>;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  notes?: string;
  paymentReference?: string;
  notifyBySms?: boolean;
  smsAlertFeePaymentId?: string;
  bookingVerificationToken?: string;

}

export interface CustomerBookingResponse {
  booking: CustomerBookingSummary;
}

export interface BookingBundleItemSummary {
  id: string;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  imageUrl?: string;
  bookingQuantity: number;
  priceAmountCents: number;
  currency: string;
  scheduledStartAt: string | Date;
  scheduledEndAt: string | Date;
  sortOrder: number;
}

export interface CustomerBookingDetail extends CustomerBookingSummary {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
}

export interface CustomerVisitReview {
  id: string | number;
  stars: number;
  comment?: string | null;
  created_at?: string | null;
  vendor_reply?: string | null;
}

export interface CustomerVisitReviewStatus {
  eligible: boolean;
  rating: CustomerVisitReview | null;
}

export interface CustomerBookingDetailResponse {
  booking: CustomerBookingDetail;
  ratingStatus: CustomerVisitReviewStatus;
}

export interface BookingSlotRequest {
  tenantSlug: string;
  locationSlug: string;
  serviceSlug: string;
  date: string;
  bookingQuantity?: number;
}

export interface BookingSlotSummary {
  startAt: string | Date;
  endAt: string | Date;
  remainingCapacity: number;
  isAvailable: boolean;
  disabledReason?: string;
}

export interface BookingSlotsResponse {
  slots: BookingSlotSummary[];
}

export interface BookingOtpRequest {
  tenantSlug: string;
  locationSlug: string;
  serviceSlug: string;
  scheduledStartAt: string;
  bookingQuantity?: number;
  customerName: string;
  customerEmail?: string;
  customerPhone?: string;
  notes?: string;
  notifyBySms?: boolean;
  channel: BookingContactVerificationChannel;
}

export interface BookingOtpResponse {
  otpId: string;
  expiresAt: string | Date;
  resendAvailableAt: string | Date;
  deliveryChannel: BookingContactVerificationChannel;
  deliveryTarget: string;
}

export interface VerifyBookingOtpRequest {
  otpId: string;
  code: string;
}

export interface VerifyBookingOtpResponse {
  verified: boolean;
  bookingVerificationToken: string;
  contactVerifiedAt: string | Date;
  contactVerificationChannel: BookingContactVerificationChannel;
}

export interface CancelCustomerBookingRequest {
  reason?: string;
}

export interface CancelCustomerBookingResponse {
  booking: CustomerBookingSummary;
}

export interface BookingPaymentProofUploadRequest {
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export interface BookingPaymentProofUploadResponse {
  proof: {
    objectKey: string;
    fileName: string;
    contentType: string;
    sizeBytes: number;
  };
  upload?: {
    method: "PUT";
    url: string;
    headers: Record<string, string>;
    expiresInSeconds: number;
  };
}

export interface SubmitBookingPaymentProofRequest {
  paymentReference: string;
  objectKey: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export type GroupFundedCampaignStatus =
  | "draft"
  | "funding"
  | "organizer_canceled"
  | "funding_failed"
  | "funded"
  | "slot_recovery"
  | "vendor_review"
  | "replacement_proposed"
  | "vendor_approved"
  | "vendor_rejected"
  | "vendor_review_expired"
  | "confirmed"
  | "vendor_canceled"
  | "policy_review_required";

export type GroupFundedContributionStatus =
  | "pending_proof"
  | "submitted"
  | "verified"
  | "rejected"
  | "refund_pending"
  | "refunded"
  | "policy_review_required";

export type GroupFundedRefundStatus = "pending" | "in_progress" | "completed" | "rejected" | "policy_review_required";

export interface GroupFundedBundleItemSummary {
  id: string | null;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  bookingQuantity: number;
  priceAmountCents: number;
  currency: "PHP";
  executionMode: "parallel" | "sequential";
  scheduledStartAt: string | Date;
  scheduledEndAt: string | Date;
  sortOrder: number;
}

export interface GroupFundedCampaignSummary {
  id: string;
  publicToken: string;
  tenantId: string;
  tenantSlug?: string | null;
  vendorName?: string;
  vendorDescription?: string;
  vendorCategory?: string;
  locationId: string;
  serviceId: string;
  isOrganizer?: boolean;
  campaignStatus: GroupFundedCampaignStatus;
  visibility: "private_link" | "public";
  organizerDisplayName: string;
  campaignTitle: string;
  description: string;
  serviceName: string;
  serviceSlug: string;
  bundleItems?: GroupFundedBundleItemSummary[];
  executionMode: "parallel" | "sequential";
  locationName: string;
  locationSlug: string;
  bookingQuantity: number;
  scheduledStartAt: string | Date;
  scheduledEndAt: string | Date;
  fundingDeadlineAt: string | Date;
  currency: "PHP";
  targetAmountCents: number;
  requiredContributionAmountCents: number;
  roundingAdjustmentCents: number;
  requiredContributors: number;
  paidParticipantCount: number;
  fundedAmountCents: number;
  fundedAt: string | Date | null;
  contributorReservationSummary?: {
    verifiedContributorCount: number;
    pendingVerificationContributorCount: number;
    vacantContributorCount: number;
    filledContributorCount: number;
  } | null;
  linkedBookingId: string | null;
  paymentDestination?: {
    methodLabel: string;
    bankName?: string;
    accountDisplayName: string;
    accountIdentifierDisplay: string;
    qrImageUrl?: string;
  } | null;
  refundSummary?: {
    totalCount: number;
    completedCount: number;
    eligibleContributionCount: number;
  } | null;
  replacementSlot?: {
    scheduledStartAt: string | Date;
    scheduledEndAt: string | Date;
    proposedAt: string | Date | null;
    note: string;
  } | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface GroupFundedContributionSummary {
  id: string;
  amountCents: number;
  currency: "PHP";
  contributionStatus: GroupFundedContributionStatus;
  paymentReference: string;
  paymentProof: BookingPaymentProofSummary | null;
  submittedAt: string | Date | null;
  verifiedAt: string | Date | null;
  rejectedAt: string | Date | null;
  rejectionReason: string;
  refundStatus: GroupFundedRefundStatus | null;
}

export interface GroupFundedRefundSummary {
  id: string;
  contributionId: string;
  amountCents: number;
  currency: "PHP";
  refundReason: string;
  refundStatus: GroupFundedRefundStatus;
  completedAt: string | Date | null;
  createdAt: string | Date;
}

export interface GroupFundedCampaignResponse {
  campaign: GroupFundedCampaignSummary & {
    contribution?: GroupFundedContributionSummary | null;
    refunds?: GroupFundedRefundSummary[];
  };
}

export interface GroupFundedCampaignsResponse {
  campaigns: Array<GroupFundedCampaignSummary & {
    contribution?: GroupFundedContributionSummary | null;
  }>;
  pagination?: PaginationMetadata;
}

export type OrganizerCampaignStatus = "draft" | "collecting" | "collected" | "refund_pending" | "cancelled" | "frozen";
export type OrganizerContributionStatus = "pending_proof" | "submitted" | "review_overdue" | "accepted" | "rejected" | "expired" | "withdrawn" | "refund_pending" | "refund_sent" | "refund_confirmed" | "refund_disputed";

export interface OrganizerCampaignContribution {
  id: string;
  campaignId: string;
  contributorUserId: string;
  contributorDisplayName?: string;
  contributorAvatarUrl?: string;
  slotNumber?: number;
  status: OrganizerContributionStatus;
  amountCents: number;
  currency: string;
  paymentReference: string;
  paymentProof?: {
    fileName: string;
    contentType: string;
    sizeBytes: number;
  } | null;
  rejectionReason?: string | null;
  resubmissionCount: number;
  reservationExpiresAt?: string | Date | null;
  reservationAttemptCount: number;
  retryAvailableAt?: string | Date | null;
  submittedAt?: string | Date | null;
  trustRating?: { average: number; count: number } | null;
}

export interface OrganizerCampaign {
  id: string;
  publicToken: string;
  bookingId: string;
  organizerUserId: string;
  organizerDisplayName: string;
  organizerAvatarUrl?: string;
  vendor?: { name: string; slug: string };
  location?: { name: string; slug: string; city: string; province: string; timezone: string };
  status: OrganizerCampaignStatus;
  visibility: "private_link" | "public";
  title: string;
  description: string;
  deadlineAt: string | Date;
  contributionFeeCents: number;
  requiredContributors: number;
  acceptedContributors?: number;
  joinedContributors?: number;
  reservedContributors?: number;
  underReviewContributors?: number;
  organizerTrustRating?: { average: number; count: number } | null;
  availableContributors?: number;
  acceptedAmountCents?: number;
  paymentInstructions: string;
  currency: string;
  scheduledStartAt?: string | Date;
  scheduledEndAt?: string | Date;
  booking?: {
    id: string;
    reference: string;
    vendorName: string;
    vendorSlug: string;
    locationName: string;
    locationSlug: string;
    locationAddress?: string;
    locationTimezone: string;
    scheduledStartAt: string | Date;
    scheduledEndAt: string | Date;
    bundleItems: BookingBundleItemSummary[];
  };
  contributions?: OrganizerCampaignContribution[];
  contribution?: OrganizerCampaignContribution;
  reimbursements?: Array<{ id: string; contributionId: string; contributorUserId: string; status: "pending" | "sent" | "confirmed" | "disputed"; amountCents: number }>;
  reimbursement?: { id: string; contributionId: string; contributorUserId: string; status: "pending" | "sent" | "confirmed" | "disputed"; amountCents: number } | null;
  events?: Array<{
    id: string;
    eventType: string;
    actorRole?: string | null;
    actorDisplayName?: string | null;
    source: string;
    metadata: Record<string, unknown>;
    createdAt: string | Date;
  }>;
  notices?: Array<{ id: string; eventType: string; title: string; body: string; createdAt: string | Date }>;
}

export interface PublicOrganizerCampaign {
  id: string;
  publicToken: string;
  status: OrganizerCampaignStatus;
  title: string;
  description: string;
  deadlineAt: string | Date;
  contributionFeeCents: number;
  requiredContributors: number;
  acceptedContributors: number;
  filledContributors: number;
  reservedContributors: number;
  underReviewContributors: number;
  availableContributors: number;
  organizerTrustRating?: { average: number; count: number } | null;
  organizerDisplayName: string;
  organizerAvatarUrl?: string;
  scheduledStartAt: string | Date;
  scheduledEndAt: string | Date;
  currency: string;
  vendor: { name: string; slug: string };
  location: { name: string; slug: string; city: string; province: string; timezone: string };
  service: { name: string; slug: string };
  booking?: {
    vendorName: string;
    vendorSlug: string;
    locationName: string;
    locationAddress?: string;
    locationTimezone: string;
    scheduledStartAt: string | Date;
    scheduledEndAt: string | Date;
    bundleItems: BookingBundleItemSummary[];
  };
}

export type GroupFundedVendorAlertEventType =
  | "campaign_created"
  | "contribution_submitted"
  | "funding_completed"
  | "capacity_hold_created"
  | "replacement_slot_accepted"
  | "replacement_slot_declined"
  | "vendor_rejected"
  | "vendor_approved"
  | "funding_deadline_expired"
  | "vendor_review_expired";

export interface GroupFundedVendorAlertEvent {
  id: string;
  campaignId: string;
  eventType: GroupFundedVendorAlertEventType;
  actorRole: string;
  source: string;
  metadata: Record<string, unknown>;
  createdAt: string | Date;
  campaign: GroupFundedCampaignSummary;
}

export interface GroupFundedVendorAlertEventsResponse {
  events: GroupFundedVendorAlertEvent[];
}

export interface VendorGroupFundedContributionSummary extends GroupFundedContributionSummary {
  campaignId: string;
  userId: string;
  participantDisplayName: string;
  verifiedByUserId: string | null;
  rejectedByUserId: string | null;
}

export interface VendorGroupFundedRefundSummary extends GroupFundedRefundSummary {
  campaignId: string;
  userId: string;
  notes: string;
  updatedAt: string | Date;
}

export interface VendorGroupFundedCapacityHoldSummary {
  id: string;
  campaignId: string;
  holdStatus: string;
  scheduledStartAt: string | Date;
  scheduledEndAt: string | Date;
  expiresAt: string | Date;
  releasedAt: string | Date | null;
  convertedBookingId: string | null;
}

export interface VendorGroupFundedCampaignDetailResponse {
  campaign: GroupFundedCampaignSummary & {
    vendorReviewStartedAt?: string | Date | null;
    vendorReviewExpiresAt?: string | Date | null;
    confirmedAt?: string | Date | null;
    canceledAt?: string | Date | null;
    cancellationReason?: string;
  };
  contributions: VendorGroupFundedContributionSummary[];
  refunds: VendorGroupFundedRefundSummary[];
  capacityHolds: VendorGroupFundedCapacityHoldSummary[];
}

export interface VendorGroupFundedContributionMutationResponse {
  campaign: Partial<GroupFundedCampaignSummary> & {
    id: string;
    campaignStatus: GroupFundedCampaignStatus;
  };
  contribution: VendorGroupFundedContributionSummary;
  refund?: VendorGroupFundedRefundSummary;
}

export interface VendorGroupFundedCampaignMutationResponse {
  campaign: GroupFundedCampaignSummary;
  refunds?: VendorGroupFundedRefundSummary[];
  booking?: VendorBookingSummary;
}

export interface VendorGroupFundedRefundMutationResponse {
  campaign: GroupFundedCampaignSummary;
  refund: VendorGroupFundedRefundSummary;
}

export interface RejectVendorGroupFundedContributionRequest {
  reason: string;
  refundDisposition?: "not_required" | "required";
}

export interface RejectVendorGroupFundedCampaignRequest {
  reason: string;
}

export interface UpdateVendorGroupFundedRefundRequest {
  refundStatus: Extract<GroupFundedRefundStatus, "in_progress" | "completed" | "policy_review_required">;
  notes?: string;
  evidenceObjectKey?: string;
  evidenceFileName?: string;
  evidenceContentType?: string;
  evidenceSizeBytes?: number;
}

export interface CreateGroupFundedCampaignRequest {
  tenantSlug: string;
  locationSlug: string;
  serviceSlug: string;
  scheduledStartAt: string;
  bookingQuantity?: number;
  executionMode?: "parallel" | "sequential";
  bundleItems?: Array<{
    serviceSlug: string;
    bookingQuantity?: number;
  }>;
  requiredContributors: number;
  fundingDeadlineAt: string;
  visibility: "private_link" | "public";
  campaignTitle?: string;
  description?: string;
}

export interface SubmitGroupFundedContributionProofRequest {
  paymentReference: string;
  paymentProofObjectKey: string;
  paymentProofFileName: string;
  paymentProofContentType: string;
  paymentProofSizeBytes: number;
}

export interface UpdateGroupFundedCampaignRequest {
  campaignTitle: string;
  description: string;
  visibility: "private_link" | "public";
}

export interface BookingPaymentProofAccessResponse {
  proof: BookingPaymentProofSummary;
  access: {
    method: "GET";
    url: string;
    expiresInSeconds: number;
  };
}

export interface RejectVendorBookingPaymentRequest {
  reason: string;
}

export interface VendorBookingSummary extends CustomerBookingSummary {
  hasPaymentProof?: boolean;
  customerUserId: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  paymentVerifiedByUserId: string | null;
  paymentRejectedByUserId: string | null;
  checkedInByUserId: string | null;
  noShowByUserId: string | null;
  organizerTrustRating?: { average: number; count: number } | null;
}

export interface PaginationMetadata {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export interface VendorBookingsResponse {
  bookings: VendorBookingSummary[];
  pagination: PaginationMetadata;
}

export interface UpdateVendorBookingStatusRequest {
  requestKey?: string;
  status: Extract<BookingStatus, "confirmed" | "canceled">;
}

export interface RescheduleVendorBookingRequest {
  requestKey?: string;
  scheduledStartAt: string;
}

export interface VendorBookingResponse {
  booking: VendorBookingSummary;
}

export interface VendorCheckInBookingRequest {
  overrideWindow?: boolean;
  overrideReason?: string;
}

export interface VendorCheckInBookingResponse {
  booking: VendorBookingSummary;
  ticket: LinkedQueueTicketSummary;
}

export interface BookingSmsFeeResponse {
  queueFee: QueueFeeSummary;
}

export interface CreateBookingSmsPaymentRequest {
  bookingVerificationToken: string;
}

export interface BookingSmsPaymentSummary {
  id: string;
  tenantId: string;
  bookingOtpId: string;
  planSlug: SubscriptionPlanSlug;
  provider: string;
  providerCheckoutSessionId: string | null;
  checkoutUrl: string | null;
  amountCents: number;
  currency: "PHP";
  status: "pending" | "paid" | "failed" | "expired" | "canceled";
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface BookingSmsPaymentResponse {
  requiresPayment: boolean;
  queueFee: QueueFeeSummary;
  payment?: BookingSmsPaymentSummary;
  checkoutSession?: {
    id: string;
    provider: string;
    providerCheckoutSessionId: string;
    checkoutUrl: string;
    status: string;
    amountCents: number;
    currency: "PHP";
  };
}

export interface BookingSmsPaymentSyncResponse {
  synced: boolean;
  paid: boolean;
  payment: BookingSmsPaymentSummary;
}

export type PublicBoardThemePresetId =
  | "classic"
  | "neura"
  | "clinic"
  | "sports"
  | "wellness"
  | "retail"
  | "food"
  | "generic";
export type PublicBoardThemeAssetType = "background" | "logo";
export type PublicBoardThemeScope = "fallback" | "tenant" | "location";
export type PublicBoardThemeBackgroundFit = "cover" | "contain";

export interface PublicBoardThemeSettings {
  presetId: PublicBoardThemePresetId;
  heroTitle: string;
  heroSubtitle: string;
  logoUrl: string;
  logoFit: PublicBoardThemeBackgroundFit;
  /** Optional CSS #RRGGBBAA color; empty or missing retains the existing background. */
  logoBackgroundColor?: string;
  backgroundImageUrl: string;
  backgroundImageFit: PublicBoardThemeBackgroundFit;
  pageBackgroundImageUrl: string;
  pageBackgroundImageFit: PublicBoardThemeBackgroundFit;
  pageBackgroundColor: string;
  cardBackgroundColor: string;
  cardAlpha: number;
  cardBorderSize: number;
  cardBorderRadius: number;
  cardBorderColor: string;
  headerColor: string;
  subheaderColor: string;
  bodyColor: string;
  buttonBackgroundColor: string;
  buttonTextColor: string;
  buttonBorderColor: string;
}

export interface PublicBoardThemeResponse {
  scope: PublicBoardThemeScope;
  theme: PublicBoardThemeSettings;
}

export interface SavePublicBoardThemeRequest {
  theme: PublicBoardThemeSettings;
  applyToAllLocations: boolean;
}

export interface PublicBoardThemeUploadRequest {
  assetType: PublicBoardThemeAssetType;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  locationSlug?: string;
}

export interface PublicBoardThemeUploadResponse {
  asset: {
    id: string;
    assetType: PublicBoardThemeAssetType;
    objectKey: string;
    publicUrl: string;
    contentType: string;
    sizeBytes: number;
  };
  upload?: {
    method: "PUT";
    url: string;
    headers: Record<string, string>;
    expiresInSeconds: number;
  };
}

export interface LocationPaymentQrUploadResponse {
  asset: {
    objectKey: string;
    publicUrl: string;
    contentType: string;
    sizeBytes: number;
  };
}

export interface CreateStoreLocationRequest {
  serviceTimingEnabled?: boolean;
  customerSelfCheckInEnabled?: boolean;
  name: string;
  slug: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
  contactEmail: string;
  contactPhone: string;
  timezone: string;
  isPrimary: boolean;
  isActive: boolean;
}

export type UpdateStoreLocationRequest = CreateStoreLocationRequest;

export interface UpdateStoreHoursRequest {
  hours: StoreHourSummary[];
}

export interface QueueStats {
  waitingCount: number;
  servedToday: number;
  currentTicketNumber: string | null;
  estimatedWaitMinutes: number;
}

export interface QueueUsage {
  periodStart: string | Date;
  periodEnd: string | Date | null;
  emailsSentThisPeriod: number;
}

export interface QueueCurrentTicket {
  currentQueueDayId?: string | null;
  id: string;
  ticketNumber: string;
  customerName: string;
  customerDisplayName?: string | null;
  calledAt: string | Date | null;
  serviceStartedAt?: string | Date | null;
  joinChannel?: JoinChannel;
  customerConfirmedAt?: string | Date | null;
  servicePriorityBand?: QueuePriorityBand;
  linkedBookingReference?: string | null;
  bookingScheduledStartAt?: string | Date | null;
}

export interface QueueListTicket {
  id: string;
  ticketNumber: string;
  customerName: string;
  customerDisplayName?: string | null;
  status: TicketStatus;
  position: number;
  joinChannel: JoinChannel;
  createdAt: string | Date;
  isCarriedOver?: boolean;
  carryOverCount?: number;
  carriedOverAt?: string | Date | null;
  carryOverExpiresAt?: string | Date | null;
  servicePriorityBand?: QueuePriorityBand;
  linkedBookingReference?: string | null;
  bookingScheduledStartAt?: string | Date | null;
}

export interface QueueOverflowTicket extends Omit<QueueListTicket, "position"> {
  position: number | null;
}

export interface QueueHistoryTicket {
  id: string;
  lookupCode?: string;
  ticketNumber: string;
  customerName: string;
  status: TicketStatus;
  createdAt: string | Date;
  updatedAt: string | Date;
  serviceCounterId?: string | null;
  rejoinDeadlineAt?: string | Date | null;
  servicePriorityBand?: QueuePriorityBand;
}

export interface QueueFocusTicket {
  journey?: import("./queueJourneyProgress").QueueJourneyProgress;
  id: string;
  lookupCode: string;
  ticketNumber: string;
  customerName: string;
  customerDisplayName?: string | null;
  status: TicketStatus;
  customerConfirmedAt?: string | Date | null;
  serviceCounterName?: string;
  barcodeRotationRequired?: boolean;
  serviceStartedAt?: string | Date | null;
  serviceEndedAt?: string | Date | null;
  servedAt?: string | Date | null;
  serviceOutcome?: "completed" | "interrupted" | null;
  statusReason?: string | null;
  isCarriedOver?: boolean;
  carryOverCount?: number;
  servicePriorityBand?: QueuePriorityBand;
  carryOverExpiresAt?: string | Date | null;
  currentQueueDayId?: string | null;
  linkedBookingReference?: string | null;
  linkedBookingId?: string | null;
  bookingScheduledStartAt?: string | Date | null;
  notifyByEmail?: boolean;
  emailJourneyMode?: "not_eligible" | "metered" | "journey_exhausted" | "unmetered";
  position: number | null;
  estimatedWaitMinutes: number;
  estimatedServiceMinutes?: number | null;
  joinedAt: string | Date;
}

export interface QueueJourneySegment {
  id: string;
  queueDayId: string;
  displayNumber: string;
  sequence: number;
  priorityBand: QueuePriorityBand;
  activatedAt: string | Date;
  endedAt: string | Date | null;
  outcome: string | null;
  outcomeReason: string | null;
}

export interface QueueDayStatus {
  id?: string | null;
  businessDate?: string;
  state?: "unopened" | "open" | "closed";
  availabilityReason?:
    | "outside_store_hours"
    | "not_opened"
    | "accepting"
    | "paused"
    | "closing_soon"
    | "reconciling"
    | "extended"
    | "closed";
  intakeMode?: "accepting" | "paused" | null;
  autoClosePhase?: "normal" | "warning" | "extended" | "overdue" | null;
  timezone?: string;
  effectiveOpensAt?: string | Date | null;
  effectiveClosesAt?: string | Date | null;
  currentClosesAt?: string | Date | null;
  warningStartsAt?: string | Date | null;
  finalWarningStartsAt?: string | Date | null;
  serverNow?: string | Date;
  version?: number | null;
  deadlineVersion?: number | null;
  closeReason?: string | null;
  reconciliationError?: string | null;
  reconciliationAttemptCount?: number;
  lastReconciledAt?: string | Date | null;
  outcomeCounts?: {
    pendingCarryOver: number;
    expired: number;
    unserved: number;
    skipped: number;
  } | null;
  isClosed: boolean;
  isPaused: boolean;
  queueDateKey: string;
  closedAt: string | Date | null;
  reopenedAt: string | Date | null;
  closureReason: string | null;
  pausedAt: string | Date | null;
  resumedAt: string | Date | null;
  pauseReason: string | null;
  pauseMode: "manual" | "auto_threshold" | null;
}

export interface QueueIntakeStatus {
  autoPauseEnabled: boolean;
  autoPauseThreshold: number | null;
  autoResumeEnabled: boolean;
  autoResumeVacancyPercent: number | null;
  currentWaitingCount: number;
  fillRatio: number | null;
  thresholdRemaining: number | null;
  resumeWaitingCount: number | null;
  state: "disabled" | "open" | "near_limit" | "paused" | "closed";
  stateLabel: string;
}

export interface UnfinishedServiceTiming {
  id: string;
  ticketNumber: string;
  status: TicketStatus;
  serviceStartedAt: string | Date;
}

export interface QueueSnapshot {
  /** Confirms this response's backend does not gate queue email delivery on quota. */
  emailQuotaPolicy?: "unmetered";
  calledTickets?: (QueueCurrentTicket & { serviceCounterId: string | null })[];
  readyWaitingCount?: number;
  counterDispatch?: { serviceCounterId: string | null; counterSlug: string | null; counterName: string; currentTicketId: string | null; canCallNext: boolean; blockReason: string | null }[];
  unfinishedServiceTiming?: UnfinishedServiceTiming[];
  tenant: TenantSummary;
  location: StoreLocationSummary | null;
  publicBoardTheme: PublicBoardThemeResponse;
  businessProfileTheme?: PublicBoardThemeResponse;
  queueDay: QueueDayStatus;
  queueIntake: QueueIntakeStatus;
  stats: QueueStats;
  activeResourceService?: { activeCount: number; requestLabel: string | null };
  current: QueueCurrentTicket | null;
  nextUp: QueueListTicket[];
  overflow: QueueOverflowTicket[];
  recovery: QueueHistoryTicket[];
  history: QueueHistoryTicket[];
  usage: QueueUsage;
  focusTicket: QueueFocusTicket | null;
}

export interface AuthResponse {
  token?: string;
  refreshToken?: string;
  csrfToken?: string;
  user: UserSummary;
  sessionExpiresAt?: string | Date | null;
}

export interface MfaChallengeResponse {
  mfaRequired: true;
  challengeToken: string;
  expiresAt: string | Date;
  methods: Array<"totp" | "recovery" | "email">;
}

export interface EmailMfaChallengeResponse {
  token: string;
  expiresAt: string | Date;
  deliveryTarget: string;
}

export type AuthLoginResponse = AuthResponse | MfaChallengeResponse;

export interface LoginRequest {
  identifier: string;
  email?: string;
  password: string;
}

export interface RegisterCustomerRequest {
  name: string;
  username: string;
  email: string;
  phone: string;
  password: string;
}

export interface RegisterVendorRequest {
  categoryId?: string;
  tenantName: string;
  tenantSlug: string;
  category: string;
  name: string;
  username: string;
  email: string;
  phone: string;
  password: string;
}

export interface CompleteVendorOnboardingRequest {
  categoryId?: string;
  tenantName: string;
  tenantSlug: string;
  category?: string;
  name: string;
  username?: string;
  email: string;
  phone: string;
}

export interface UsernameAvailabilityResponse {
  username: string;
  available: boolean;
  valid: boolean;
  message: string;
}

export interface TenantSlugAvailabilityResponse {
  tenantSlug: string;
  available: boolean;
  valid: boolean;
  message: string;
}

export interface PublicVendorLocation {
  name: string;
  slug: string;
  city: string;
  province: string;
  country: string;
  contactEmail: string;
  contactPhone: string;
  addressLine1?: string;
  addressLine2?: string;
  isPrimary: boolean;
  hours: StoreHourSummary[];
  timezone?: string;
  imageUrl?: string;
  openStatus?: Pick<StoreOpenStatus, "isOpen" | "summary">;
}

export interface PublicVendorService {
  name: string;
  slug: string;
  description: string;
  durationMinutes: number;
  allowBookingQuantity: boolean;
  bookingQuantityLabel: string;
  bookingQuantityMin?: number;
  bookingQuantityMax?: number;
  manualPaymentRequired: boolean;
  priceAmountCents: number;
  currency: "PHP";
  priceDisplay: string;
  imageUrl?: string;
  locationServiceId?: string;
  capacity?: number;
  groupFunded?: GroupFundedLocationServiceSettings;
}

export interface PublicVendorProfile {
  name: string;
  businessName?: string;
  slug: string;
  category: string;
  description: string;
  imageUrl: string;
  capabilities: {
    queue: boolean;
    booking: boolean;
    campaigns: boolean;
    branding: boolean;
  };
  services: PublicVendorService[];
  locations: PublicVendorLocation[];
  locationServices?: LocationServiceSummary[];
  publicBoardTheme?: PublicBoardThemeResponse | null;
  businessProfileTheme?: PublicBoardThemeResponse | null;
  location: {
    name: string;
    slug: string;
    city: string;
    province: string;
    country: string;
  };
}

export interface PublicVendorListResponse {
  vendors: PublicVendorProfile[];
  nextCursor?: string | null;
}

export interface PublicVendorProfileResponse {
  vendor: PublicVendorProfile;
}

export interface JoinQueueRequest {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  notifyByEmail: boolean;
  notifyBySms: boolean;
  notes: string;
  joinChannel: JoinChannel;
  turnstileToken?: string;
}

export type OtpDeliveryChannel = "email" | "sms";

export interface RequestJoinOtpResponse {
  otpId: string;
  expiresAt: string | Date;
  resendAvailableAt: string | Date;
  deliveryChannel: OtpDeliveryChannel;
  deliveryTarget: string;
}

export interface VerifyJoinOtpRequest {
  otpId: string;
  code: string;
}

export interface CancelQueueTicketRequest {
  customerEmail?: string;
  customerPhone?: string;
}

export interface QueueJoinPaymentSummary {
  id: string;
  locationSlug?: string | null;
  tenantId: string;
  tenantName?: string;
  tenantSlug?: string;
  otpId: string;
  planSlug: SubscriptionPlanSlug;
  provider: string;
  providerCheckoutSessionId: string | null;
  checkoutUrl: string | null;
  amountCents: number;
  currency: "PHP";
  status: "pending" | "paid" | "failed" | "expired" | "canceled";
  ticketId: string | null;
  ticketLookupCode: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface QueueJoinPaymentResponse {
  requiresPayment: boolean;
  queueFee: QueueFeeSummary;
  payment?: QueueJoinPaymentSummary;
  checkoutSession?: {
    id: string;
    provider: string;
    providerCheckoutSessionId: string;
    checkoutUrl: string;
    status: string;
    amountCents: number;
    currency: "PHP";
  };
  ticket?: TicketMutationResponse["ticket"];
  snapshot?: QueueSnapshot;
}

export interface QueueJoinPaymentSyncResponse {
  synced: boolean;
  paid: boolean;
  payment: QueueJoinPaymentSummary;
  ticket?: TicketMutationResponse["ticket"];
  snapshot?: QueueSnapshot;
}

export interface CreateWalkInTicketRequest {
  serviceId?: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  notifyByEmail: boolean;
  notifyBySms: boolean;
  notes: string;
}

export interface UpdateTenantSettingsRequest {
  name: string;
  publicProfileDisplayName?: string;
  publicProfileDescription?: string;
  publicProfileCategory: string;
  businessCategoryId?: string | null;
  queuePrefix: string;
  averageServiceMinutes: number | string;
  notificationThreshold: number | string;
  autoPauseEnabled: boolean;
  autoPauseThreshold: number | string;
  autoResumeEnabled: boolean;
  autoResumeVacancyPercent: number | string;
}

export interface CustomerNotificationSettings {
  bookingAlerts: boolean;
  queueAlerts: boolean;
  campaignAlerts?: boolean;

  preferredContactMethod: "in_app" | "email" | "sms";
}

export interface TenantNotificationSettings {
  queueJoin: boolean;
  bookingIntake: boolean;
  paymentProofReview: boolean;
  bookingStatusChanges: boolean;
}

export type UpdateCustomerNotificationSettingsRequest = CustomerNotificationSettings;

export interface UpdateCustomerNotificationSettingsResponse {
  notificationSettings: CustomerNotificationSettings;
}

export type UpdateTenantNotificationSettingsRequest = TenantNotificationSettings;

export interface UpdateTenantNotificationSettingsResponse {
  notificationSettings: TenantNotificationSettings;
}

export interface PlatformOverviewResponse {
  totals: {
    tenants: number;
    users: number;
    activeSubscriptions: number;
    queueJoinPayments: number;
    paidQueueJoinPayments: number;
    queueJoinRevenueCents: number;
    failedQueueJoinPayments: number;
  };
  queueFees: QueueFeeSetting[];
  recentPayments: QueueJoinPaymentSummary[];
  analytics: {
    revenueTrend: Array<{ period: string; amountCents: number }>;
    paymentStatusMix: Array<{ status: string; count: number }>;
    subscriptionsByPlan: Array<{ planSlug: SubscriptionPlanSlug; count: number }>;
    tenantGrowth: Array<{ period: string; count: number }>;
    userGrowth: Array<{ period: string; count: number }>;
  };
}

export interface PlatformQueueFeesResponse {
  queueFees: QueueFeeSetting[];
}

export interface PlatformSettingsResponse {
  settings: {
    enterpriseInquiryEmail: string;
    defaultTimezone: string;
    mobileApprovedHosts: string[];
    maxImageUploadKb: number;
  };
}

export interface UpdatePlatformSettingsRequest {
  enterpriseInquiryEmail: string;
  defaultTimezone: string;
  mobileApprovedHosts: string[];
  maxImageUploadKb?: number;
  reason: string;
  expectedSettings?: PlatformSettingsResponse["settings"];
}

export interface UpdatePlatformQueueFeesRequest {
  queueFees: Array<{
    planSlug: SubscriptionPlanSlug;
    enabled: boolean;
    amountCents: number;
  }>;
}

export interface PlatformPlansResponse {
  plans: SubscriptionPlan[];
}

export interface UpdatePlatformPlanRequest {
  plan: SubscriptionPlan;
}

export interface ServiceCounterSummary {
  id: string;
  tenantId: string;
  locationId: string;
  name: string;
  slug: string;
  isActive: boolean;
  assignedUserIds: string[];
}

export interface VendorStaffSummary {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  role: TenantRole;
  isActive?: boolean;
  assignedCounterIds: string[];
}

export interface VendorStaffResponse {
  staff: VendorStaffSummary[];
  staffSeatLimit: number;
}

export interface AddVendorStaffRequest {
  email: string;
  role: TenantRole;
}

export interface UpdateVendorStaffRequest {
  role?: TenantRole;
  isActive?: boolean;
}

export interface SaveServiceCounterRequest {
  name: string;
  slug: string;
  isActive: boolean;
  assignedUserIds: string[];
}

export interface ServiceCountersResponse {
  counters: ServiceCounterSummary[];
  counterLimit: number;
}

export interface PlatformListResponse<T> {
  items: T[];
}

export interface TicketMutationResponse {
  ticket: {
    id: string;
    lookupCode?: string;
    ticketNumber: string;
    customerName?: string;
    status: TicketStatus;
  };
  snapshot: QueueSnapshot;
}

export interface QueueHistoryResponse {
  tickets: QueueHistoryTicket[];
}

export interface VendorClientSummary {
  id: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  visitCount: number;
  latestTicketNumber: string;
  latestStatus: TicketStatus;
  latestVisitAt: string | Date;
  notifyByEmail: boolean;
  notifyBySms: boolean;
}

export interface VendorClientsResponse {
  historyDays: number;
  historyLabel: string;
  clients: VendorClientSummary[];
}

export interface CustomerAccountTicketSummary {
  id: string;
  lookupCode: string;
  ticketNumber: string;
  tenantName: string;
  tenantSlug: string;
  locationName: string;
  locationSlug: string;
  status: TicketStatus;
  statusReason?: string | null;
  carryOverExpiresAt?: string | Date | null;
  currentQueueDayId?: string | null;
  journeySegments?: QueueJourneySegment[];
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface CustomerAccountOverviewResponse {
  user: {
    id: string;
    name: string;
    displayName: string;
    avatarUrl: string;
    username: string | null;
    email: string | null;
    phone: string | null;
    emailVerified: boolean;
    mfaEnabled: boolean;
    totpMfaEnabled?: boolean;
    emailMfaEnabled?: boolean;
    hasPassword?: boolean;
    mfaRequired: boolean;
  };
  notificationSettings: CustomerNotificationSettings;
  tickets: CustomerAccountTicketSummary[];
}

export interface CustomerProfileUpdateRequest {
  name: string;
  displayName?: string;
}

export interface CustomerProfileUpdateResponse extends AuthActionResponse {
  user: CustomerAccountOverviewResponse["user"];
}

export interface CustomerAvatarUploadResponse extends AuthActionResponse {
  user: CustomerAccountOverviewResponse["user"];
  avatarUrl: string;
}

export interface CustomerAccountHistoryResponse {
  tickets: CustomerAccountTicketSummary[];
  pagination?: PaginationMetadata;
}

export interface OAuthProvidersResponse {
  providers: OAuthProviderAvailability;
}

export interface EnterpriseInquiryRequest {
  businessName: string;
  contactName: string;
  email: string;
  phone: string;
  message: string;
  honeypot?: string;
  turnstileToken?: string;
}

export interface EnterpriseInquiryResponse {
  sent: boolean;
}

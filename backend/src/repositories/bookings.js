const crypto = require("node:crypto");
const db = require("../config/db");

function appendBookingScopeFilters(options, filters, values, prefix = "") {
  for (const [option, column] of [["tenantId", "tenant_id"], ["locationId", "location_id"], ["customerUserId", "customer_user_id"]]) {
    if (options[option]) {
      values.push(Number(options[option]));
      filters.push(`${prefix}${column} = $${values.length}`);
    }
  }
}

const BOOKING_COLUMNS = `
  bookings.id,
  bookings.reference,
  bookings.tenant_id,
  bookings.location_id,
  bookings.service_id,
  bookings.customer_user_id,
  bookings.customer_name,
  bookings.customer_email,
  bookings.customer_phone,
  bookings.booking_quantity,
  (to_jsonb(bookings)->>'selection_contract_version')::int AS selection_contract_version,
  to_jsonb(bookings)->>'selection_revision' AS selection_revision,
  (to_jsonb(bookings)->>'selection_payment_required')::boolean AS selection_payment_required,
  bookings.execution_mode,
  bookings.scheduled_start_at,
  bookings.scheduled_end_at,
  bookings.status,
  bookings.notes,
  bookings.payment_reference,
  bookings.payment_status,
  bookings.payment_proof_object_key,
  bookings.payment_proof_file_name,
  bookings.payment_proof_content_type,
  bookings.payment_proof_size_bytes,
  bookings.payment_proof_uploaded_at,
  bookings.payment_verified_at,
  bookings.payment_verified_by_user_id,
  bookings.payment_rejected_at,
  bookings.payment_rejected_by_user_id,
  bookings.payment_rejection_reason,
  bookings.pending_expires_at,
  bookings.expired_at,
  bookings.expiration_reason,
  bookings.fulfillment_outcome_reason,
  bookings.refund_eligible,
  bookings.fulfillment_resolved_at,
  bookings.notify_by_email,
  bookings.notify_by_sms,
  bookings.sms_alert_fee_payment_id,
  bookings.contact_verified_at,
  bookings.contact_verification_channel,
  bookings.queue_ticket_id,
  bookings.checked_in_at,
  bookings.checked_in_by_user_id,
  bookings.no_show_at,
  bookings.no_show_by_user_id,
  bookings.check_in_window_notified_at,
  bookings.check_in_closing_notified_at,
  bookings.group_funded_booking_id,
  bookings.booking_payment_source,
  bookings.organizer_campaign_opt_in,
  bookings.created_at,
  bookings.updated_at,
  group_funded_bookings.public_token AS group_funded_public_token,
  COALESCE(NULLIF(group_funded_organizer.display_name, ''), group_funded_bookings.organizer_display_name) AS group_funded_organizer_display_name,
  group_funded_bookings.campaign_status AS group_funded_campaign_status,
  group_funded_bookings.visibility AS group_funded_visibility,
  group_funded_bookings.campaign_title AS group_funded_campaign_title,
  group_funded_bookings.description AS group_funded_description,
  group_funded_bookings.funding_deadline_at AS group_funded_funding_deadline_at,
  group_funded_bookings.target_amount_cents AS group_funded_target_amount_cents,
  group_funded_bookings.required_contribution_amount_cents AS group_funded_required_contribution_amount_cents,
  group_funded_bookings.rounding_adjustment_cents AS group_funded_rounding_adjustment_cents,
  group_funded_bookings.required_contributors AS group_funded_required_contributors,
  group_funded_bookings.paid_participant_count AS group_funded_paid_participant_count,
  group_funded_bookings.funded_amount_cents AS group_funded_funded_amount_cents,
  group_funded_bookings.funded_at AS group_funded_funded_at,
  group_funded_bookings.confirmed_at AS group_funded_confirmed_at,
  tenants.name AS tenant_name,
  tenants.slug AS tenant_slug,
  store_locations.name AS location_name,
  store_locations.slug AS location_slug,
  store_locations.customer_self_check_in_enabled AS location_customer_self_check_in_enabled,
  store_locations.address_line1 AS location_address_line1,
  store_locations.address_line2 AS location_address_line2,
  store_locations.city AS location_city,
  store_locations.province AS location_province,
  store_locations.timezone AS location_timezone,
  vendor_services.name AS service_name,
  vendor_services.slug AS service_slug,
  vendor_services.image_url AS service_image_url,
  vendor_services.manual_payment_required AS service_manual_payment_required,
  vendor_services.price_amount_cents AS service_price_amount_cents,
  vendor_services.currency AS service_currency,
  vendor_services.price_display AS service_price_display,
  store_locations.payment_method_label AS location_payment_method_label,
  store_locations.payment_bank_name AS location_payment_bank_name,
  store_locations.payment_account_display_name AS location_payment_account_display_name,
  store_locations.payment_account_identifier_display AS location_payment_account_identifier_display,
  store_locations.payment_qr_image_url AS location_payment_qr_image_url,
  store_locations.payment_qr_active AS location_payment_qr_active,
  tickets.ticket_number AS queue_ticket_number,
  tickets.lookup_code AS queue_ticket_lookup_code,
  tickets.status AS queue_ticket_status,
  COALESCE((
    SELECT json_agg(json_build_object(
      'id', booking_bundle_items.id,
      'serviceId', booking_bundle_items.service_id,
      'serviceName', booking_bundle_items.service_name_snapshot,
      'serviceSlug', booking_bundle_items.service_slug_snapshot,
      'imageUrl', (
        SELECT bundle_services.image_url
        FROM vendor_services bundle_services
        WHERE bundle_services.id = booking_bundle_items.service_id
          AND bundle_services.tenant_id = booking_bundle_items.tenant_id
        LIMIT 1
      ),
      'bookingQuantity', booking_bundle_items.booking_quantity,
      'priceAmountCents', booking_bundle_items.price_amount_cents,
      'currency', booking_bundle_items.currency,
      'scheduledStartAt', booking_bundle_items.scheduled_start_at,
      'scheduledEndAt', booking_bundle_items.scheduled_end_at,
      'sortOrder', booking_bundle_items.sort_order
    ) ORDER BY booking_bundle_items.sort_order, booking_bundle_items.id)
    FROM booking_bundle_items
    WHERE booking_bundle_items.booking_id = bookings.id
      AND booking_bundle_items.tenant_id = bookings.tenant_id
      AND booking_bundle_items.location_id = bookings.location_id
  ), '[]'::json) AS booking_bundle_items,
  COALESCE((
    SELECT json_agg(json_build_object(
      'id', group_funded_booking_items.id,
      'serviceId', group_funded_booking_items.service_id,
      'serviceName', group_funded_booking_items.service_name_snapshot,
      'serviceSlug', group_funded_booking_items.service_slug_snapshot,
      'bookingQuantity', group_funded_booking_items.booking_quantity,
      'priceAmountCents', group_funded_booking_items.price_amount_cents,
      'currency', group_funded_booking_items.currency,
      'executionMode', group_funded_booking_items.execution_mode,
      'scheduledStartAt', group_funded_booking_items.scheduled_start_at,
      'scheduledEndAt', group_funded_booking_items.scheduled_end_at,
      'sortOrder', group_funded_booking_items.sort_order
    ) ORDER BY group_funded_booking_items.sort_order, group_funded_booking_items.id)
    FROM group_funded_booking_items
    WHERE group_funded_booking_items.campaign_id = bookings.group_funded_booking_id
  ), '[]'::json) AS group_funded_bundle_items
`;

function buildQueryClient(client) {
  return client || db.pool;
}

function mapBooking(row) {
  if (!row) {
    return null;
  }

  // A booking awaiting manual payment keeps that requirement if the
  // service's current settings later change.
  const recordedManualPayment = row.booking_payment_source !== "group_funded"
    && (row.payment_status === "pending" || Boolean(row.payment_proof_object_key));

  return {
    _id: String(row.id),
    reference: row.reference,
    tenantId: String(row.tenant_id),
    tenantName: row.tenant_name || "",
    tenantSlug: row.tenant_slug || "",
    locationId: String(row.location_id),
    locationName: row.location_name || "",
    locationSlug: row.location_slug || "",
    locationAddress: [
      row.location_address_line1,
      row.location_address_line2,
      row.location_city,
      row.location_province
    ].filter(Boolean).join(", "),
    locationTimezone: row.location_timezone || "Asia/Manila",
    serviceId: String(row.service_id),
    serviceName: row.service_name || "",
    serviceSlug: row.service_slug || "",
    serviceImageUrl: row.service_image_url || "",
    serviceManualPaymentRequired: Number(row.selection_contract_version) === 4
      ? row.selection_payment_required === true
      : recordedManualPayment || Boolean(row.service_manual_payment_required),
    servicePriceAmountCents: Number(row.service_price_amount_cents || 0),
    serviceCurrency: row.service_currency || "PHP",
    servicePriceDisplay: row.service_price_display || "",
    bundleItems: Array.isArray(row.booking_bundle_items) ? row.booking_bundle_items.map((item) => ({
      id: String(item.id),
      serviceId: String(item.serviceId),
      serviceName: item.serviceName,
      serviceSlug: item.serviceSlug,
      imageUrl: item.imageUrl || "",
      bookingQuantity: Number(item.bookingQuantity),
      priceAmountCents: Number(item.priceAmountCents),
      currency: item.currency || "PHP",
      scheduledStartAt: item.scheduledStartAt,
      scheduledEndAt: item.scheduledEndAt,
      sortOrder: Number(item.sortOrder || 0)
    })) : [],
    groupFundedBundleItems: Array.isArray(row.group_funded_bundle_items) ? row.group_funded_bundle_items.map((item) => ({
      _id: String(item.id),
      serviceId: String(item.serviceId),
      serviceNameSnapshot: item.serviceName,
      serviceSlugSnapshot: item.serviceSlug,
      bookingQuantity: Number(item.bookingQuantity || 1),
      priceAmountCents: Number(item.priceAmountCents || 0),
      currency: item.currency || "PHP",
      executionMode: item.executionMode || "parallel",
      scheduledStartAt: item.scheduledStartAt,
      scheduledEndAt: item.scheduledEndAt,
      sortOrder: Number(item.sortOrder || 0)
    })) : [],
    locationPaymentMethodLabel: row.location_payment_method_label || "",
    locationPaymentBankName: row.location_payment_bank_name || "",
    locationPaymentAccountDisplayName: row.location_payment_account_display_name || "",
    locationPaymentAccountIdentifierDisplay: row.location_payment_account_identifier_display || "",
    locationPaymentQrImageUrl: row.location_payment_qr_image_url || "",
    locationPaymentQrActive: Boolean(row.location_payment_qr_active),
    customerSelfCheckInEnabled: row.location_customer_self_check_in_enabled === true,
    customerUserId: row.customer_user_id ? String(row.customer_user_id) : null,
    customerName: row.customer_name,
    customerEmail: row.customer_email || "",
    customerPhone: row.customer_phone || "",
    bookingQuantity: Number(row.booking_quantity || 1),
    selectionContractVersion: Number(row.selection_contract_version || 1),
    selectionRevision: row.selection_revision || null,
    executionMode: row.execution_mode || "parallel",
    scheduledStartAt: row.scheduled_start_at,
    scheduledEndAt: row.scheduled_end_at,
    status: row.status,
    notes: row.notes || "",
    paymentReference: row.payment_reference || "",
    paymentStatus: row.payment_status,
    paymentProofObjectKey: row.payment_proof_object_key || "",
    paymentProofFileName: row.payment_proof_file_name || "",
    paymentProofContentType: row.payment_proof_content_type || "",
    paymentProofSizeBytes: row.payment_proof_size_bytes ? Number(row.payment_proof_size_bytes) : null,
    paymentProofUploadedAt: row.payment_proof_uploaded_at || null,
    paymentVerifiedAt: row.payment_verified_at || null,
    paymentVerifiedByUserId: row.payment_verified_by_user_id ? String(row.payment_verified_by_user_id) : null,
    paymentRejectedAt: row.payment_rejected_at || null,
    paymentRejectedByUserId: row.payment_rejected_by_user_id ? String(row.payment_rejected_by_user_id) : null,
    paymentRejectionReason: row.payment_rejection_reason || "",
    pendingExpiresAt: row.pending_expires_at || null,
    expiredAt: row.expired_at || null,
    expirationReason: row.expiration_reason || "",
    fulfillmentOutcomeReason: row.fulfillment_outcome_reason || "",
    refundEligible: Boolean(row.refund_eligible),
    fulfillmentResolvedAt: row.fulfillment_resolved_at || null,
    notifyByEmail: row.notify_by_email !== false,
    notifyBySms: Boolean(row.notify_by_sms),
    smsAlertFeePaymentId: row.sms_alert_fee_payment_id || "",
    contactVerifiedAt: row.contact_verified_at || null,
    contactVerificationChannel: row.contact_verification_channel || null,
    queueTicketId: row.queue_ticket_id ? String(row.queue_ticket_id) : null,
    queueTicketNumber: row.queue_ticket_number || "",
    queueTicketLookupCode: row.queue_ticket_lookup_code || "",
    queueTicketStatus: row.queue_ticket_status || null,
    checkedInAt: row.checked_in_at || null,
    checkedInByUserId: row.checked_in_by_user_id ? String(row.checked_in_by_user_id) : null,
    noShowAt: row.no_show_at || null,
    noShowByUserId: row.no_show_by_user_id ? String(row.no_show_by_user_id) : null,
    checkInWindowNotifiedAt: row.check_in_window_notified_at || null,
    checkInClosingNotifiedAt: row.check_in_closing_notified_at || null,
    groupFundedBookingId: row.group_funded_booking_id ? String(row.group_funded_booking_id) : null,
    bookingPaymentSource: row.booking_payment_source || "standard",
    organizerCampaignOptIn: Boolean(row.organizer_campaign_opt_in),
    groupFundedCampaign: row.group_funded_public_token
      ? {
          id: row.group_funded_booking_id ? String(row.group_funded_booking_id) : null,
          publicToken: row.group_funded_public_token,
          organizerDisplayName: row.group_funded_organizer_display_name || "",
          campaignStatus: row.group_funded_campaign_status,
          visibility: row.group_funded_visibility,
          campaignTitle: row.group_funded_campaign_title || row.service_name || "",
          description: row.group_funded_description || "",
          fundingDeadlineAt: row.group_funded_funding_deadline_at,
          currency: row.service_currency || "PHP",
          targetAmountCents: Number(row.group_funded_target_amount_cents || 0),
          requiredContributionAmountCents: Number(row.group_funded_required_contribution_amount_cents || 0),
          roundingAdjustmentCents: Number(row.group_funded_rounding_adjustment_cents || 0),
          requiredContributors: Number(row.group_funded_required_contributors || 0),
          paidParticipantCount: Number(row.group_funded_paid_participant_count || 0),
          fundedAmountCents: Number(row.group_funded_funded_amount_cents || 0),
          fundedAt: row.group_funded_funded_at || null,
          confirmedAt: row.group_funded_confirmed_at || null
        }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function generateBookingReference() {
  return `BKG-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

async function createBooking(data, options = {}) {
  const queryClient = buildQueryClient(options.client);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const result = await queryClient.query(
        `
          INSERT INTO bookings (
            reference,
            tenant_id,
            location_id,
            service_id,
            customer_user_id,
            customer_name,
            customer_email,
            customer_phone,
            booking_quantity,
            execution_mode,
            scheduled_start_at,
            scheduled_end_at,
            status,
            notes,
            payment_reference,
            payment_status,
            pending_expires_at,
            notify_by_email,
            notify_by_sms,
            sms_alert_fee_payment_id,
            contact_verified_at,
            contact_verification_channel,
            organizer_campaign_opt_in
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending', $13, $14, 'unpaid', $15, $16, $17, $18, $19, $20, $21)
          RETURNING *
        `,
        [
          generateBookingReference(),
          Number(data.tenantId),
          Number(data.locationId),
          Number(data.serviceId),
          data.customerUserId ? Number(data.customerUserId) : null,
          data.customerName,
          data.customerEmail || null,
          data.customerPhone || null,
          Number(data.bookingQuantity || 1),
          data.executionMode || "parallel",
          data.scheduledStartAt,
          data.scheduledEndAt,
          data.notes || null,
          data.paymentReference || null,
          data.pendingExpiresAt || null,
          data.notifyByEmail !== false,
          Boolean(data.notifyBySms),
          data.smsAlertFeePaymentId || null,
          data.contactVerifiedAt || null,
          data.contactVerificationChannel || null,
          Boolean(data.organizerCampaignOptIn)
        ]
      );

      const bookingId = result.rows[0].id;
      if (Array.isArray(data.bundleItems) && data.bundleItems.length) {
        for (const item of data.bundleItems) {
          await queryClient.query(
            `
              INSERT INTO booking_bundle_items (
                booking_id, tenant_id, location_id, service_id, service_name_snapshot, service_slug_snapshot,
                booking_quantity, price_amount_cents, currency, scheduled_start_at, scheduled_end_at, sort_order
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            `,
            [
              Number(bookingId), Number(data.tenantId), Number(data.locationId), Number(item.serviceId),
              item.serviceName, item.serviceSlug, Number(item.bookingQuantity), Number(item.priceAmountCents),
              item.currency || "PHP", item.scheduledStartAt, item.scheduledEndAt, Number(item.sortOrder || 0)
            ]
          );
        }
      }
      return findBookingById(bookingId, { client: queryClient });
    } catch (error) {
      if (error.code !== "23505" || attempt === 4) {
        throw error;
      }
    }
  }

  return null;
}

async function createGroupFundedBooking(data, options = {}) {
  const queryClient = buildQueryClient(options.client);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const result = await queryClient.query(
        `
          INSERT INTO bookings (
            reference,
            tenant_id,
            location_id,
            service_id,
            customer_user_id,
            customer_name,
            customer_email,
            customer_phone,
            booking_quantity,
            execution_mode,
            scheduled_start_at,
            scheduled_end_at,
            status,
            notes,
            payment_reference,
            payment_status,
            payment_verified_at,
            payment_verified_by_user_id,
            pending_expires_at,
            notify_by_email,
            notify_by_sms,
            contact_verified_at,
            contact_verification_channel,
            group_funded_booking_id,
            booking_payment_source
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'confirmed', $13, $14, 'paid', $15, $16, NULL, $17, $18, $19, $20, $21, 'group_funded')
          RETURNING *
        `,
        [
          generateBookingReference(),
          Number(data.tenantId),
          Number(data.locationId),
          Number(data.serviceId),
          data.customerUserId ? Number(data.customerUserId) : null,
          data.customerName,
          data.customerEmail || null,
          data.customerPhone || null,
          Number(data.bookingQuantity || 1),
          data.executionMode || "parallel",
          data.scheduledStartAt,
          data.scheduledEndAt,
          data.notes || null,
          data.paymentReference || null,
          data.paymentVerifiedAt || new Date().toISOString(),
          data.paymentVerifiedByUserId ? Number(data.paymentVerifiedByUserId) : null,
          data.notifyByEmail !== false,
          Boolean(data.notifyBySms),
          data.contactVerifiedAt || null,
          data.contactVerificationChannel || null,
          Number(data.groupFundedBookingId)
        ]
      );

      const bookingId = result.rows[0].id;
      const bundleItems = Array.isArray(data.bundleItems) && data.bundleItems.length
        ? data.bundleItems
        : [{
            serviceId: data.serviceId,
            serviceName: data.serviceName || "Service",
            serviceSlug: data.serviceSlug || "",
            bookingQuantity: data.bookingQuantity || 1,
            priceAmountCents: data.priceAmountCents || 0,
            currency: data.currency || "PHP",
            scheduledStartAt: data.scheduledStartAt,
            scheduledEndAt: data.scheduledEndAt,
            sortOrder: 0
          }];
      for (const item of bundleItems) {
        await queryClient.query(
          `
            INSERT INTO booking_bundle_items (
              booking_id, tenant_id, location_id, service_id, service_name_snapshot, service_slug_snapshot,
              booking_quantity, price_amount_cents, currency, scheduled_start_at, scheduled_end_at, sort_order
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          `,
          [
            Number(bookingId), Number(data.tenantId), Number(data.locationId), Number(item.serviceId),
            item.serviceName, item.serviceSlug, Number(item.bookingQuantity), Number(item.priceAmountCents),
            item.currency || "PHP", item.scheduledStartAt, item.scheduledEndAt, Number(item.sortOrder || 0)
          ]
        );
      }

      return findBookingById(bookingId, { client: queryClient });
    } catch (error) {
      if (error.code !== "23505" || attempt === 4) {
        throw error;
      }
    }
  }

  return null;
}

function bookingIdParameter(value) {
  const decimal = String(value);
  if (!["string", "number"].includes(typeof value) || (typeof value === "number" && !Number.isSafeInteger(value)) || !/^[1-9]\d{0,18}$/u.test(decimal)
    || BigInt(decimal) > 9223372036854775807n) {
    const error = new Error("Invalid booking identifier."); error.statusCode = 400; throw error;
  }
  return value;
}

async function findBookingById(id, options = {}) {
  const result = await buildQueryClient(options.client).query(
    `
      SELECT ${BOOKING_COLUMNS}
      FROM bookings
      INNER JOIN tenants ON tenants.id = bookings.tenant_id
      INNER JOIN store_locations ON store_locations.id = bookings.location_id
      INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
      LEFT JOIN group_funded_bookings ON group_funded_bookings.id = bookings.group_funded_booking_id
      LEFT JOIN users group_funded_organizer ON group_funded_organizer.id = group_funded_bookings.organizer_user_id
      LEFT JOIN tickets ON tickets.id = bookings.queue_ticket_id
      WHERE bookings.id = $1
      LIMIT 1
    `,
    [bookingIdParameter(id)]
  );

  return mapBooking(result.rows[0]);
}

async function findBookingByIdForUpdate(id, options = {}) {
  const result = await buildQueryClient(options.client).query(
    `
      SELECT ${BOOKING_COLUMNS}
      FROM bookings
      INNER JOIN tenants ON tenants.id = bookings.tenant_id
      INNER JOIN store_locations ON store_locations.id = bookings.location_id
      INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
      LEFT JOIN group_funded_bookings ON group_funded_bookings.id = bookings.group_funded_booking_id
      LEFT JOIN users group_funded_organizer ON group_funded_organizer.id = group_funded_bookings.organizer_user_id
      LEFT JOIN tickets ON tickets.id = bookings.queue_ticket_id
      WHERE bookings.id = $1
      FOR UPDATE OF bookings
      LIMIT 1
    `,
    [bookingIdParameter(id)]
  );

  return mapBooking(result.rows[0]);
}

async function listBookingsForCustomer(userId, options = {}) {
  if (options.page || options.pageSize || options.offset !== undefined) {
    const pageSize = Math.min(Math.max(Number(options.pageSize || options.limit || 10) || 10, 1), 100);
    const offset = Math.max(Number(options.offset || 0) || 0, 0);
    const queryClient = buildQueryClient(options.client);
    const params = [Number(userId)];
    const filters = ["bookings.customer_user_id = $1"];

    if (options.status && options.status !== "all") {
      params.push(String(options.status));
      filters.push(`bookings.status = $${params.length}`);
    }

    if (options.scheduledDateFrom && options.scheduledDateTo) {
      params.push(String(options.scheduledDateFrom));
      params.push(String(options.scheduledDateTo));
      filters.push(`(bookings.scheduled_start_at AT TIME ZONE store_locations.timezone)::date BETWEEN $${params.length - 1}::date AND $${params.length}::date`);
    } else if (options.scheduledDateFrom) {
      params.push(String(options.scheduledDateFrom));
      filters.push(`(bookings.scheduled_start_at AT TIME ZONE store_locations.timezone)::date >= $${params.length}::date`);
    } else if (options.scheduledDateTo) {
      params.push(String(options.scheduledDateTo));
      filters.push(`(bookings.scheduled_start_at AT TIME ZONE store_locations.timezone)::date <= $${params.length}::date`);
    }

    if (options.search) {
      const searchPattern = `%${options.search}%`;
      params.push(searchPattern);
      filters.push(`(
        bookings.reference ILIKE $${params.length} OR
        bookings.customer_name ILIKE $${params.length} OR
        bookings.customer_email ILIKE $${params.length} OR
        vendor_services.name ILIKE $${params.length} OR
        tenants.name ILIKE $${params.length}
      )`);
    }

    const whereClause = filters.join(" AND ");
    const countResult = await queryClient.query(
      `
        SELECT COUNT(*)::int AS count
        FROM bookings
        INNER JOIN tenants ON tenants.id = bookings.tenant_id
        INNER JOIN store_locations ON store_locations.id = bookings.location_id
        INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
        WHERE ${whereClause}
      `,
      params
    );
    const listParams = [...params, pageSize, offset];
    const result = await queryClient.query(
      `
        SELECT ${BOOKING_COLUMNS}
        FROM bookings
        INNER JOIN tenants ON tenants.id = bookings.tenant_id
        INNER JOIN store_locations ON store_locations.id = bookings.location_id
        INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
        LEFT JOIN group_funded_bookings ON group_funded_bookings.id = bookings.group_funded_booking_id
        LEFT JOIN users group_funded_organizer ON group_funded_organizer.id = group_funded_bookings.organizer_user_id
        LEFT JOIN tickets ON tickets.id = bookings.queue_ticket_id
        WHERE ${whereClause}
        ORDER BY bookings.scheduled_start_at ASC, bookings.created_at ASC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `,
      listParams
    );

    return {
      bookings: result.rows.map(mapBooking),
      totalItems: Number(countResult.rows[0]?.count || 0)
    };
  }

  const limit = Math.min(Math.max(Number(options.limit || 50) || 50, 1), 100);
  const result = await buildQueryClient(options.client).query(
    `
      SELECT ${BOOKING_COLUMNS}
      FROM bookings
      INNER JOIN tenants ON tenants.id = bookings.tenant_id
      INNER JOIN store_locations ON store_locations.id = bookings.location_id
      INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
      LEFT JOIN group_funded_bookings ON group_funded_bookings.id = bookings.group_funded_booking_id
      LEFT JOIN users group_funded_organizer ON group_funded_organizer.id = group_funded_bookings.organizer_user_id
      LEFT JOIN tickets ON tickets.id = bookings.queue_ticket_id
      WHERE bookings.customer_user_id = $1
      ORDER BY bookings.scheduled_start_at ASC, bookings.created_at ASC
      LIMIT $2
    `,
    [Number(userId), limit]
  );

  return result.rows.map(mapBooking);
}

async function listBookingsForTenant(tenantId, options = {}) {
  let page = Number(options.page);
  let pageSize = Number(options.pageSize);
  if (isNaN(page) || page < 1) {
    if (options.limit !== undefined) {
      page = 1;
      pageSize = Number(options.limit);
    } else {
      page = 1;
    }
  }
  if (isNaN(pageSize) || pageSize < 1) {
    pageSize = 10;
  }

  const offset = (page - 1) * pageSize;
  const params = [Number(tenantId)];
  const filters = ["bookings.tenant_id = $1"];

  if (options.locationId) {
    params.push(Number(options.locationId));
    filters.push(`bookings.location_id = $${params.length}`);
  }

  if (options.statuses?.length) {
    const includesExpired = options.statuses.includes("expired");
    const storedStatuses = options.statuses.filter(status => status !== "expired");
    const clauses = [];
    if (storedStatuses.length) {
      params.push(storedStatuses);
      clauses.push(`(bookings.expired_at IS NULL AND bookings.status = ANY($${params.length}::text[]))`);
    }
    if (includesExpired) clauses.push("bookings.expired_at IS NOT NULL");
    filters.push(`(${clauses.join(" OR ")})`);
  } else if (options.status === "expired") {
    filters.push("bookings.expired_at IS NOT NULL");
  } else if (options.status) {
    params.push(String(options.status));
    filters.push(`bookings.status = $${params.length}`);
    // Expired records display as expired, even though their stored status is canceled.
    filters.push("bookings.expired_at IS NULL");
  }

  const hasStatus = Boolean(options.status || options.statuses?.length);
  if (!hasStatus && options.hideNonActive === true) {
    filters.push("bookings.status IN ('pending', 'confirmed', 'rescheduled')");
    filters.push("bookings.expired_at IS NULL");
  }

  if (!hasStatus && options.hideCompleted === true) {
    filters.push("bookings.status <> 'completed'");
  }
  if (options.paymentStatuses?.length) {
    params.push(options.paymentStatuses);
    filters.push(`bookings.payment_status = ANY($${params.length}::text[])`);
  }
  if (typeof options.checkedIn === "boolean") {
    filters.push(`bookings.checked_in_at IS ${options.checkedIn ? "NOT " : ""}NULL`);
  }
  if (typeof options.hasReceipt === "boolean") {
    filters.push(`NULLIF(bookings.payment_proof_object_key, '') IS ${options.hasReceipt ? "NOT " : ""}NULL`);
  }

  if (options.overlapDates && options.scheduledDateFrom && options.scheduledDateTo) {
    params.push(String(options.scheduledDateFrom));
    params.push(String(options.scheduledDateTo));
    filters.push(`(bookings.scheduled_start_at AT TIME ZONE store_locations.timezone) < ($${params.length}::date + INTERVAL '1 day') AND (bookings.scheduled_end_at AT TIME ZONE store_locations.timezone) > $${params.length - 1}::date`);
  } else if (options.scheduledDateFrom && options.scheduledDateTo) {
    params.push(String(options.scheduledDateFrom));
    params.push(String(options.scheduledDateTo));
    filters.push(`(bookings.scheduled_start_at AT TIME ZONE store_locations.timezone)::date BETWEEN $${params.length - 1}::date AND $${params.length}::date`);
  } else if (options.scheduledDateFrom) {
    params.push(String(options.scheduledDateFrom));
    filters.push(`(bookings.scheduled_start_at AT TIME ZONE store_locations.timezone)::date >= $${params.length}::date`);
  } else if (options.scheduledDateTo) {
    params.push(String(options.scheduledDateTo));
    filters.push(`(bookings.scheduled_start_at AT TIME ZONE store_locations.timezone)::date <= $${params.length}::date`);
  }

  if (options.search) {
    const searchPattern = `%${options.search}%`;
    params.push(searchPattern);
    filters.push(`(
      bookings.reference ILIKE $${params.length} OR
      bookings.customer_name ILIKE $${params.length} OR
      bookings.customer_email ILIKE $${params.length} OR
      bookings.customer_phone ILIKE $${params.length} OR
      vendor_services.name ILIKE $${params.length}
    )`);
  }

  const whereClause = filters.join(" AND ");

  // 1. Get total count
  const countParams = [...params];
  const countResult = await buildQueryClient(options.client).query(
    `
      SELECT COUNT(*)::int AS count
      FROM bookings
      INNER JOIN store_locations ON store_locations.id = bookings.location_id
      INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
      WHERE ${whereClause}
    `,
    countParams
  );
  const totalItems = Number(countResult.rows[0]?.count || 0);

  // 2. Fetch paginated records
  const listParams = [...params];
  const limitPlaceholder = listParams.length + 1;
  const offsetPlaceholder = listParams.length + 2;
  listParams.push(pageSize);
  listParams.push(offset);
  const direction = options.direction === "desc" ? "DESC" : "ASC";
  const sortColumn = options.sort === "customer" ? "LOWER(bookings.customer_name)"
    : options.sort === "reference" ? "bookings.reference" : "bookings.scheduled_start_at";

  const queryText = `
    SELECT ${BOOKING_COLUMNS}
    FROM bookings
    INNER JOIN tenants ON tenants.id = bookings.tenant_id
    INNER JOIN store_locations ON store_locations.id = bookings.location_id
    INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
    LEFT JOIN group_funded_bookings ON group_funded_bookings.id = bookings.group_funded_booking_id
    LEFT JOIN users group_funded_organizer ON group_funded_organizer.id = group_funded_bookings.organizer_user_id
    LEFT JOIN tickets ON tickets.id = bookings.queue_ticket_id
    WHERE ${whereClause}
    ORDER BY
      ${sortColumn} ${direction},
      bookings.created_at ASC,
      bookings.id ASC
    LIMIT $${limitPlaceholder} OFFSET $${offsetPlaceholder}
  `;

  const result = await buildQueryClient(options.client).query(queryText, listParams);
  const bookings = result.rows.map(mapBooking);

  return {
    bookings,
    totalItems
  };
}

async function countOverlappingActiveBookings(tenantId, options = {}) {
  const result = await buildQueryClient(options.client).query(
    `
      SELECT COUNT(*)::int AS count
      FROM booking_bundle_items
      INNER JOIN bookings ON bookings.id = booking_bundle_items.booking_id
      WHERE booking_bundle_items.tenant_id = $1
        AND booking_bundle_items.location_id = $2
        AND ($3::bigint IS NULL OR booking_bundle_items.service_id = $3::bigint)
        AND bookings.status = ANY($4::text[])
        AND booking_bundle_items.scheduled_start_at < $6::timestamptz
        AND booking_bundle_items.scheduled_end_at > $5::timestamptz
        AND ($7::bigint IS NULL OR bookings.id <> $7::bigint)
    `,
    [
      Number(tenantId),
      Number(options.locationId),
      options.serviceId ? Number(options.serviceId) : null,
      ["pending", "confirmed", "rescheduled"],
      options.startsAt,
      options.endsAt,
      options.excludeBookingId ? Number(options.excludeBookingId) : null
    ]
  );

  return Number(result.rows[0]?.count || 0);
}

async function updateBooking(id, data, options = {}) {
  const sets = [];
  const values = [];

  for (const [field, column] of [
    ["status", "status"],
    ["scheduledStartAt", "scheduled_start_at"],
    ["scheduledEndAt", "scheduled_end_at"],
    ["notes", "notes"],
    ["paymentReference", "payment_reference"],
    ["paymentStatus", "payment_status"],
    ["paymentProofObjectKey", "payment_proof_object_key"],
    ["paymentProofFileName", "payment_proof_file_name"],
    ["paymentProofContentType", "payment_proof_content_type"],
    ["paymentProofSizeBytes", "payment_proof_size_bytes"],
    ["paymentProofUploadedAt", "payment_proof_uploaded_at"],
    ["paymentVerifiedAt", "payment_verified_at"],
    ["paymentVerifiedByUserId", "payment_verified_by_user_id"],
    ["paymentRejectedAt", "payment_rejected_at"],
    ["paymentRejectedByUserId", "payment_rejected_by_user_id"],
    ["paymentRejectionReason", "payment_rejection_reason"],
    ["pendingExpiresAt", "pending_expires_at"],
    ["expiredAt", "expired_at"],
    ["expirationReason", "expiration_reason"],
    ["notifyByEmail", "notify_by_email"],
    ["notifyBySms", "notify_by_sms"],
    ["smsAlertFeePaymentId", "sms_alert_fee_payment_id"],
    ["contactVerifiedAt", "contact_verified_at"],
    ["contactVerificationChannel", "contact_verification_channel"],
    ["queueTicketId", "queue_ticket_id"],
    ["checkedInAt", "checked_in_at"],
    ["checkedInByUserId", "checked_in_by_user_id"],
    ["noShowAt", "no_show_at"],
    ["noShowByUserId", "no_show_by_user_id"],
    ["checkInWindowNotifiedAt", "check_in_window_notified_at"],
    ["checkInClosingNotifiedAt", "check_in_closing_notified_at"]
  ]) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      values.push(data[field]);
      sets.push(`${column} = $${values.length}`);
    }
  }

  if (!sets.length) {
    return findBookingById(id, options);
  }

  values.push(Number(id));
  const arrivalGuard = options.requireUnarrived
    ? "AND queue_ticket_id IS NULL AND checked_in_at IS NULL AND status IN ('pending', 'confirmed', 'rescheduled')"
    : "";
  const result = await buildQueryClient(options.client).query(
    `
      UPDATE bookings
      SET ${sets.join(", ")}
      WHERE id = $${values.length} ${arrivalGuard}
    `,
    values
  );
  if (options.requireUnarrived && result.rowCount !== 1) {
    const error = new Error("This booking has changed or has already been checked in. Refresh and manage an arrived customer from the live queue.");
    error.statusCode = 409;
    throw error;
  }

  return findBookingById(id, options);
}

async function updateBookingBundleItemIntervals(bookingId, data, options = {}) {
  const result = await buildQueryClient(options.client).query(`UPDATE booking_bundle_items i
    SET scheduled_start_at=plan.starts_at,scheduled_end_at=plan.ends_at
    FROM jsonb_to_recordset($4::jsonb) AS plan(id BIGINT,starts_at TIMESTAMPTZ,ends_at TIMESTAMPTZ)
    WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.booking_id=$3 AND i.id=plan.id RETURNING i.id`,
  [data.tenantId,data.locationId,bookingId,JSON.stringify(data.items.map(item => ({
    id: item.id, starts_at: item.startsAt, ends_at: item.endsAt
  })))]);
  if (result.rowCount !== data.items.length) {
    const error = new Error("Booking items changed. Refresh the booking.");
    error.statusCode = 409;
    throw error;
  }
}

async function listBookingsForCheckInReminder(options = {}) {
  const queryClient = buildQueryClient(options.client);
  const now = options.now || new Date().toISOString();
  const type = options.type === "closing" ? "closing" : "window";
  const filters = [
    "bookings.status IN ('confirmed', 'rescheduled')",
    "bookings.queue_ticket_id IS NULL",
    "bookings.checked_in_at IS NULL"
  ];
  const values = [now];

  if (type === "closing") {
    filters.push("bookings.check_in_closing_notified_at IS NULL");
    filters.push("bookings.scheduled_start_at + INTERVAL '10 minutes' <= $1::timestamptz");
    filters.push("bookings.scheduled_start_at + INTERVAL '15 minutes' >= $1::timestamptz");
  } else {
    filters.push("bookings.check_in_window_notified_at IS NULL");
    filters.push("bookings.scheduled_start_at - INTERVAL '15 minutes' <= $1::timestamptz");
    filters.push("bookings.scheduled_start_at + INTERVAL '15 minutes' >= $1::timestamptz");
  }

  appendBookingScopeFilters(options, filters, values, "bookings.");

  const result = await queryClient.query(
    `
      SELECT ${BOOKING_COLUMNS}
      FROM bookings
      INNER JOIN tenants ON tenants.id = bookings.tenant_id
      INNER JOIN store_locations ON store_locations.id = bookings.location_id
      INNER JOIN vendor_services ON vendor_services.id = bookings.service_id
      LEFT JOIN group_funded_bookings ON group_funded_bookings.id = bookings.group_funded_booking_id
      LEFT JOIN users group_funded_organizer ON group_funded_organizer.id = group_funded_bookings.organizer_user_id
      LEFT JOIN tickets ON tickets.id = bookings.queue_ticket_id
      WHERE ${filters.join(" AND ")}
      ORDER BY bookings.scheduled_start_at ASC
      LIMIT 100
    `,
    values
  );

  return result.rows.map(mapBooking);
}

async function markBookingCheckInReminderSent(id, type, options = {}) {
  const column = type === "closing"
    ? "check_in_closing_notified_at"
    : "check_in_window_notified_at";
  await buildQueryClient(options.client).query(
    `
      UPDATE bookings
      SET ${column} = NOW()
      WHERE id = $1
    `,
    [Number(id)]
  );
}

async function updateBookingByQueueTicketId(queueTicketId, data, options = {}) {
  const sets = [];
  const values = [];

  for (const [field, column] of [
    ["status", "status"],
    ["notes", "notes"],
    ["fulfillmentOutcomeReason", "fulfillment_outcome_reason"],
    ["refundEligible", "refund_eligible"],
    ["fulfillmentResolvedAt", "fulfillment_resolved_at"]
  ]) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      values.push(data[field]);
      sets.push(`${column} = $${values.length}`);
    }
  }

  if (!sets.length) {
    return null;
  }

  values.push(Number(queueTicketId));
  const result = await buildQueryClient(options.client).query(
    `
      UPDATE bookings
      SET ${sets.join(", ")}
      WHERE queue_ticket_id = $${values.length}
      RETURNING id
    `,
    values
  );

  if (!result.rows[0]) {
    return null;
  }

  return findBookingById(result.rows[0].id, options);
}

async function getPendingBookingExpiryCutoff(options = {}) {
  const result = await buildQueryClient(options.client).query("SELECT clock_timestamp() AS cutoff");
  return result.rows[0].cutoff.toISOString();
}

function pendingExpiryQuery(options) {
  const values = [options.now || new Date().toISOString()];
  const filters = ["status = 'pending'", "pending_expires_at IS NOT NULL",
    "pending_expires_at <= $1::timestamptz", "payment_proof_object_key IS NULL",
    "checked_in_at IS NULL", "queue_ticket_id IS NULL"];
  for (const [key, column] of [["tenantId", "tenant_id"], ["locationId", "location_id"], ["customerUserId", "customer_user_id"]]) {
    if (options[key]) { values.push(options[key]); filters.push(`${column} = $${values.length}`); }
  }
  return { values, filters };
}

async function listPendingBookingExpiryScopes(options = {}) {
  const { values, filters } = pendingExpiryQuery(options);
  const result = await buildQueryClient(options.client).query(`SELECT DISTINCT tenant_id::text,location_id::text
    FROM bookings WHERE ${filters.join(" AND ")} ORDER BY tenant_id::text,location_id::text`, values);
  return result.rows.map(row => ({ tenantId: row.tenant_id, locationId: row.location_id }));
}

// Call only while holding the location-first system expiry transaction.
async function expirePendingBookings(options = {}) {
  if (!options.client || !options.tenantId || !options.locationId) {
    const error = new Error("Booking expiry requires a scoped transaction client.");
    error.statusCode = 400;
    throw error;
  }
  const { values, filters } = pendingExpiryQuery(options);
  values.push(options.reason || "Expired after pending booking window.");
  const result = await options.client.query(`UPDATE bookings
    SET status='canceled',expired_at=$1::timestamptz,expiration_reason=$${values.length}
    WHERE ${filters.join(" AND ")} RETURNING id`, values);
  return result.rows.map(row => String(row.id));
}

module.exports = {
  createBooking,
  createGroupFundedBooking,
  findBookingById,
  findBookingByIdForUpdate,
  listBookingsForCustomer,
  listBookingsForTenant,
  countOverlappingActiveBookings,
  expirePendingBookings,
  listPendingBookingExpiryScopes,
  getPendingBookingExpiryCutoff,
  listBookingsForCheckInReminder,
  markBookingCheckInReminderSent,
  updateBooking,
  updateBookingBundleItemIntervals,
  updateBookingByQueueTicketId
};

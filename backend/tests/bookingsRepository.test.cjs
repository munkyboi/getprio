const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function resolveMockPath(requestPath, baseDir) {
  if (!requestPath.startsWith(".")) {
    return require.resolve(requestPath, { paths: [baseDir] });
  }

  const absoluteBase = path.resolve(baseDir, requestPath);
  const candidates = [
    absoluteBase,
    `${absoluteBase}.js`,
    `${absoluteBase}.ts`,
    path.join(absoluteBase, "index.js"),
    path.join(absoluteBase, "index.ts")
  ];

  for (const candidate of candidates) {
    try {
      return require.resolve(candidate);
    } catch {
      // Try next candidate.
    }
  }

  throw new Error(`Unable to resolve mock path: ${requestPath}`);
}

function requireWithMocks(targetPath, mocks) {
  const resolvedTarget = require.resolve(targetPath);
  const originals = new Map();

  try {
    for (const [requestPath, mockExports] of Object.entries(mocks)) {
      const resolvedDependency = resolveMockPath(requestPath, path.dirname(resolvedTarget));
      originals.set(resolvedDependency, require.cache[resolvedDependency]);
      require.cache[resolvedDependency] = {
        id: resolvedDependency,
        filename: resolvedDependency,
        loaded: true,
        exports: mockExports
      };
    }

    delete require.cache[resolvedTarget];
    return require(resolvedTarget);
  } finally {
    delete require.cache[resolvedTarget];
    for (const [resolvedDependency, originalEntry] of originals.entries()) {
      if (originalEntry) {
        require.cache[resolvedDependency] = originalEntry;
      } else {
        delete require.cache[resolvedDependency];
      }
    }
  }
}

test("booking reads exclude bundle rows from another tenant or location", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query: String(query), params });
          return { rows: [] };
        }
      }
    }
  });

  await bookingsRepository.findBookingById(1);

  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /booking_bundle_items\.booking_id = bookings\.id/);
  assert.match(calls[0].query, /booking_bundle_items\.tenant_id = bookings\.tenant_id/);
  assert.match(calls[0].query, /booking_bundle_items\.location_id = bookings\.location_id/);
});

test("vendor booking list orders incoming requests by newest created date", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });
          if (/SELECT COUNT\(\*\)/.test(query)) {
            return { rows: [{ count: 0 }] };
          }
          return { rows: [] };
        }
      }
    }
  });

  const result = await bookingsRepository.listBookingsForTenant(1, {
    locationId: 2,
    limit: 100
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /SELECT COUNT\(\*\)/);
  assert.deepEqual(calls[0].params, [1, 2]);

  assert.match(
    calls[1].query,
    /ORDER BY\s+bookings\.scheduled_start_at ASC,\s+bookings\.created_at ASC,\s+bookings\.id ASC\s+LIMIT \$3 OFFSET \$4/s
  );
  assert.deepEqual(calls[1].params, [1, 2, 100, 0]);
  assert.deepEqual(result.bookings, []);
  assert.equal(result.totalItems, 0);
});

test("customer booking list supports pagination metadata", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });
          if (/SELECT COUNT\(\*\)/.test(query)) {
            return { rows: [{ count: 7 }] };
          }
          return {
            rows: [
              {
                id: 11,
                reference: "BKG-11",
                tenant_id: 1,
                tenant_name: "Demo Tenant",
                tenant_slug: "demo",
                location_id: 2,
                location_name: "Main",
                location_slug: "main",
                service_id: 3,
                service_name: "Consultation",
                service_slug: "consultation",
                booking_quantity: 1,
                customer_user_id: 9,
                customer_name: "Customer",
                customer_email: "customer@example.com",
                customer_phone: "09170000000",
                scheduled_start_at: new Date("2026-06-29T02:00:00.000Z"),
                scheduled_end_at: new Date("2026-06-29T03:00:00.000Z"),
                status: "pending",
                notes: null,
                payment_reference: null,
                payment_status: "unpaid",
                payment_proof_object_key: null,
                payment_proof_file_name: null,
                payment_proof_content_type: null,
                payment_proof_size_bytes: null,
                payment_proof_uploaded_at: null,
                payment_verified_at: null,
                payment_verified_by_user_id: null,
                payment_rejected_at: null,
                payment_rejected_by_user_id: null,
                payment_rejection_reason: null,
                pending_expires_at: null,
                expired_at: null,
                expiration_reason: null,
                contact_verified_at: null,
                contact_verification_channel: null,
                notify_by_email: true,
                notify_by_sms: false,
                sms_alert_fee_payment_id: null,
                queue_ticket_id: null,
                checked_in_at: null,
                no_show_at: null,
                created_at: new Date("2026-06-28T02:00:00.000Z"),
                updated_at: new Date("2026-06-28T02:00:00.000Z")
              }
            ]
          };
        }
      }
    }
  });

  const result = await bookingsRepository.listBookingsForCustomer(11, {
    pageSize: 5,
    offset: 5
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /SELECT COUNT\(\*\)/);
  assert.deepEqual(calls[0].params, [11]);
  assert.match(calls[1].query, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(calls[1].params, [11, 5, 5]);
  assert.equal(result.totalItems, 7);
  assert.equal(result.bookings[0]._id, "11");
  assert.equal(result.bookings[0].groupFundedBookingId, null);
  assert.equal(result.bookings[0].bookingPaymentSource, "standard");
});

test("customer booking list keeps pagination placeholders aligned when date filters are present", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });
          if (/SELECT COUNT\(\*\)/.test(query)) {
            return { rows: [{ count: 2 }] };
          }
          return { rows: [] };
        }
      }
    }
  });

  await bookingsRepository.listBookingsForCustomer(11, {
    page: 2,
    pageSize: 5,
    offset: 5,
    scheduledDateFrom: "2026-07-01",
    scheduledDateTo: "2026-07-31"
  });

  assert.equal(calls.length, 2);
  assert.match(
    calls[1].query,
    /LIMIT \$4 OFFSET \$5/
  );
  assert.deepEqual(calls[1].params, [11, "2026-07-01", "2026-07-31", 5, 5]);
});

test("vendor booking list applies search filters and timezone-aware scheduled date range filters", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });
          if (/SELECT COUNT\(\*\)/.test(query)) {
            return { rows: [{ count: 42 }] };
          }
          return { rows: [] };
        }
      }
    }
  });

  const result = await bookingsRepository.listBookingsForTenant(1, {
    locationId: 2,
    page: 2,
    pageSize: 15,
    status: "confirmed",
    scheduledDateFrom: "2026-06-25",
    scheduledDateTo: "2026-06-28",
    search: "Alice"
  });

  assert.equal(calls.length, 2);

  assert.match(calls[0].query, /SELECT COUNT\(\*\)/);
  assert.match(
    calls[0].query,
    /\(bookings\.scheduled_start_at AT TIME ZONE store_locations\.timezone\)::date BETWEEN \$4::date AND \$5::date/
  );
  assert.match(calls[0].query, /bookings\.customer_name ILIKE \$6/);
  assert.deepEqual(calls[0].params, [1, 2, "confirmed", "2026-06-25", "2026-06-28", "%Alice%"]);

  assert.match(
    calls[1].query,
    /LIMIT \$7 OFFSET \$8/
  );
  assert.deepEqual(calls[1].params, [1, 2, "confirmed", "2026-06-25", "2026-06-28", "%Alice%", 15, 15]);
  assert.equal(result.totalItems, 42);
});

test("pending booking expiration requires transaction scope and excludes proof and arrival", async () => {
  const calls = [];
  const client = { query: async (query, params) => { calls.push({query,params}); return {rows:[{id:123}]}; } };
  const repository = requireWithMocks("../src/repositories/bookings.js", { "../config/db": {pool:{query:async () => assert.fail("must use scoped client")}} });
  await assert.rejects(repository.expirePendingBookings({tenantId:1}),{statusCode:400});
  const expiredIds = await repository.expirePendingBookings({client,tenantId:'1',locationId:'10',now:'2026-06-23T07:00:00.000Z',reason:'Expired'});
  assert.deepEqual(expiredIds,['123']);
  assert.match(calls[0].query,/payment_proof_object_key IS NULL/);
  assert.match(calls[0].query,/checked_in_at IS NULL/);
  assert.match(calls[0].query,/queue_ticket_id IS NULL/);
  assert.match(calls[0].query,/tenant_id = \$2/);
  assert.match(calls[0].query,/location_id = \$3/);
  assert.deepEqual(calls[0].params,['2026-06-23T07:00:00.000Z','1','10','Expired']);
});

test("booking creation retries once on duplicate reference and then reloads the inserted booking", async () => {
  const calls = [];
  let insertAttempts = 0;
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });

          if (String(query).includes("INSERT INTO bookings")) {
            insertAttempts += 1;
            if (insertAttempts === 1) {
              const error = new Error("duplicate key");
              error.code = "23505";
              throw error;
            }

            return { rows: [{ id: 77 }] };
          }

          if (String(query).includes("WHERE bookings.id = $1")) {
            return {
              rows: [
                {
                  id: 77,
                  reference: "BKG-RETRY",
                  tenant_id: 1,
                  location_id: 2,
                  service_id: 3,
                  customer_user_id: null,
                  customer_name: "Retry Customer",
                  customer_email: null,
                  customer_phone: null,
                  booking_quantity: 1,
                  scheduled_start_at: new Date("2026-06-23T08:00:00.000Z"),
                  scheduled_end_at: new Date("2026-06-23T09:00:00.000Z"),
                  status: "pending",
                  notes: null,
                  payment_reference: null,
                  payment_status: "unpaid",
                  payment_proof_object_key: null,
                  payment_proof_file_name: null,
                  payment_proof_content_type: null,
                  payment_proof_size_bytes: null,
                  payment_proof_uploaded_at: null,
                  payment_verified_at: null,
                  payment_verified_by_user_id: null,
                  payment_rejected_at: null,
                  payment_rejected_by_user_id: null,
                  payment_rejection_reason: null,
                  pending_expires_at: null,
                  expired_at: null,
                  expiration_reason: null,
                  notify_by_email: true,
                  notify_by_sms: false,
                  sms_alert_fee_payment_id: null,
                  contact_verified_at: null,
                  contact_verification_channel: null,
                  queue_ticket_id: null,
                  checked_in_at: null,
                  checked_in_by_user_id: null,
                  no_show_at: null,
                  no_show_by_user_id: null,
                  created_at: new Date("2026-06-23T08:00:00.000Z"),
                  updated_at: new Date("2026-06-23T08:00:00.000Z"),
                  tenant_name: "Tenant",
                  tenant_slug: "tenant",
                  location_name: "Main",
                  location_slug: "main",
                  service_name: "Consultation",
                  service_slug: "consultation",
                  service_manual_payment_required: false,
                  service_price_amount_cents: 0,
                  service_currency: "PHP",
                  service_price_display: "Free",
                  location_payment_method_label: "",
                  location_payment_account_display_name: "",
                  location_payment_account_identifier_display: "",
                  location_payment_qr_image_url: "",
                  location_payment_qr_active: false,
                  queue_ticket_number: null,
                  queue_ticket_lookup_code: null,
                  queue_ticket_status: null
                }
              ]
            };
          }

          throw new Error(`Unexpected query: ${String(query)}`);
        }
      }
    }
  });

  const booking = await bookingsRepository.createBooking({
    tenantId: 1,
    locationId: 2,
    serviceId: 3,
    customerName: "Retry Customer",
    scheduledStartAt: "2026-06-23T08:00:00.000Z",
    scheduledEndAt: "2026-06-23T09:00:00.000Z"
  });

  assert.equal(insertAttempts, 2);
  assert.equal(booking._id, "77");
  assert.equal(calls.filter((call) => String(call.query).includes("INSERT INTO bookings")).length, 2);
  assert.equal(calls.filter((call) => String(call.query).includes("WHERE bookings.id = $1")).length, 1);
});

test("group-funded booking creation inserts one confirmed paid linked organizer booking", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });
          const sql = String(query);
          if (sql.includes("INSERT INTO bookings")) {
            assert.match(sql, /'confirmed'/);
            assert.match(sql, /'paid'/);
            assert.match(sql, /group_funded_booking_id/);
            assert.match(sql, /booking_payment_source/);
            assert.equal(params[4], 42);
            assert.equal(params[20], 100);
            return { rows: [{ id: 88 }] };
          }
          if (sql.includes("INSERT INTO booking_bundle_items")) {
            assert.equal(params[0], 88);
            assert.equal(params[1], 1);
            assert.equal(params[2], 2);
            assert.equal(params[3], 3);
            return { rows: [] };
          }
          if (sql.includes("WHERE bookings.id = $1")) {
            return {
              rows: [
                {
                  id: 88,
                  reference: "BKG-GROUP",
                  tenant_id: 1,
                  location_id: 2,
                  service_id: 3,
                  customer_user_id: 42,
                  customer_name: "Organizer",
                  customer_email: "organizer@example.com",
                  customer_phone: "09170000000",
                  booking_quantity: 2,
                  scheduled_start_at: new Date("2026-07-20T02:00:00.000Z"),
                  scheduled_end_at: new Date("2026-07-20T03:00:00.000Z"),
                  status: "confirmed",
                  notes: "Group-funded booking approved by vendor.",
                  payment_reference: "group-funded:100",
                  payment_status: "paid",
                  payment_proof_object_key: null,
                  payment_proof_file_name: null,
                  payment_proof_content_type: null,
                  payment_proof_size_bytes: null,
                  payment_proof_uploaded_at: null,
                  payment_verified_at: new Date("2026-07-18T02:00:00.000Z"),
                  payment_verified_by_user_id: 9,
                  payment_rejected_at: null,
                  payment_rejected_by_user_id: null,
                  payment_rejection_reason: null,
                  pending_expires_at: null,
                  expired_at: null,
                  expiration_reason: null,
                  notify_by_email: true,
                  notify_by_sms: false,
                  sms_alert_fee_payment_id: null,
                  contact_verified_at: null,
                  contact_verification_channel: null,
                  queue_ticket_id: null,
                  checked_in_at: null,
                  checked_in_by_user_id: null,
                  no_show_at: null,
                  no_show_by_user_id: null,
                  group_funded_booking_id: 100,
                  booking_payment_source: "group_funded",
                  created_at: new Date("2026-07-18T02:00:00.000Z"),
                  updated_at: new Date("2026-07-18T02:00:00.000Z"),
                  tenant_name: "Tenant",
                  tenant_slug: "tenant",
                  location_name: "Main",
                  location_slug: "main",
                  service_name: "Consultation",
                  service_slug: "consultation",
                  service_manual_payment_required: false,
                  service_price_amount_cents: 50000,
                  service_currency: "PHP",
                  service_price_display: "PHP 500",
                  location_payment_method_label: "",
                  location_payment_account_display_name: "",
                  location_payment_account_identifier_display: "",
                  location_payment_qr_image_url: "",
                  location_payment_qr_active: false,
                  queue_ticket_number: null,
                  queue_ticket_lookup_code: null,
                  queue_ticket_status: null
                }
              ]
            };
          }
          throw new Error(`Unexpected query: ${sql}`);
        }
      }
    }
  });

  const booking = await bookingsRepository.createGroupFundedBooking({
    tenantId: 1,
    locationId: 2,
    serviceId: 3,
    customerUserId: 42,
    customerName: "Organizer",
    customerEmail: "organizer@example.com",
    customerPhone: "09170000000",
    bookingQuantity: 2,
    scheduledStartAt: "2026-07-20T02:00:00.000Z",
    scheduledEndAt: "2026-07-20T03:00:00.000Z",
    paymentReference: "group-funded:100",
    paymentVerifiedByUserId: 9,
    groupFundedBookingId: 100
  });

  assert.equal(calls.length, 3);
  assert.equal(booking.status, "confirmed");
  assert.equal(booking.paymentStatus, "paid");
  assert.equal(booking.groupFundedBookingId, "100");
  assert.equal(booking.bookingPaymentSource, "group_funded");
});

test("booking updates return the current booking when no fields change and skip queue-ticket updates with no data", async () => {
  const calls = [];
  const client = {
    query: async (query, params) => {
      calls.push({ query, params });
      return {
        rows: [
          {
            id: 10,
            reference: "BKG-10",
            tenant_id: 1,
            location_id: 2,
            service_id: 3,
            customer_user_id: null,
            customer_name: "Customer",
            customer_email: null,
            customer_phone: null,
            booking_quantity: 1,
            scheduled_start_at: new Date("2026-06-23T08:00:00.000Z"),
            scheduled_end_at: new Date("2026-06-23T09:00:00.000Z"),
            status: "pending",
            notes: null,
            payment_reference: null,
            payment_status: "unpaid",
            payment_proof_object_key: null,
            payment_proof_file_name: null,
            payment_proof_content_type: null,
            payment_proof_size_bytes: null,
            payment_proof_uploaded_at: null,
            payment_verified_at: null,
            payment_verified_by_user_id: null,
            payment_rejected_at: null,
            payment_rejected_by_user_id: null,
            payment_rejection_reason: null,
            pending_expires_at: null,
            expired_at: null,
            expiration_reason: null,
            notify_by_email: true,
            notify_by_sms: false,
            sms_alert_fee_payment_id: null,
            contact_verified_at: null,
            contact_verification_channel: null,
            queue_ticket_id: null,
            checked_in_at: null,
            checked_in_by_user_id: null,
            no_show_at: null,
            no_show_by_user_id: null,
            created_at: new Date("2026-06-23T08:00:00.000Z"),
            updated_at: new Date("2026-06-23T08:00:00.000Z"),
            tenant_name: "Tenant",
            tenant_slug: "tenant",
            location_name: "Main",
            location_slug: "main",
            service_name: "Consultation",
            service_slug: "consultation",
            service_manual_payment_required: false,
            service_price_amount_cents: 0,
            service_currency: "PHP",
            service_price_display: "Free",
            location_payment_method_label: "",
            location_payment_account_display_name: "",
            location_payment_account_identifier_display: "",
            location_payment_qr_image_url: "",
            location_payment_qr_active: false,
            queue_ticket_number: null,
            queue_ticket_lookup_code: null,
            queue_ticket_status: null
          }
        ]
      };
    }
  };
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: client
    }
  });

  const booking = await bookingsRepository.updateBooking(10, {}, { client });
  const queueTicketUpdate = await bookingsRepository.updateBookingByQueueTicketId(5, {}, { client });

  assert.equal(booking._id, "10");
  assert.equal(queueTicketUpdate, null);
  assert.equal(calls.length, 1);
});

test("count overlapping active bookings uses the expected time window and exclusion id", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });
          return { rows: [{ count: 3 }] };
        }
      }
    }
  });

  const count = await bookingsRepository.countOverlappingActiveBookings(1, {
    client: {
      query: async (query, params) => {
        calls.push({ query, params });
        return { rows: [{ count: 3 }] };
      }
    },
    locationId: 2,
    serviceId: 3,
    startsAt: "2026-06-23T08:00:00.000Z",
    endsAt: "2026-06-23T09:00:00.000Z",
    excludeBookingId: 4
  });

  assert.equal(count, 3);
  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /FROM booking_bundle_items\s+INNER JOIN bookings ON bookings\.id = booking_bundle_items\.booking_id/s);
  assert.match(calls[0].query, /\(\$3::bigint IS NULL OR booking_bundle_items\.service_id = \$3::bigint\)/);
  assert.match(calls[0].query, /booking_bundle_items\.scheduled_start_at < \$6::timestamptz/);
  assert.match(calls[0].query, /\(\$7::bigint IS NULL OR bookings\.id <> \$7::bigint\)/);
  assert.deepEqual(calls[0].params, [1, 2, 3, ["pending", "confirmed", "rescheduled"], "2026-06-23T08:00:00.000Z", "2026-06-23T09:00:00.000Z", 4]);
});

test("count overlapping active bookings can count branch-wide capacity across services", async () => {
  const calls = [];
  const bookingsRepository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": {
      pool: {
        query: async (query, params) => {
          calls.push({ query, params });
          return { rows: [{ count: 1 }] };
        }
      }
    }
  });

  const count = await bookingsRepository.countOverlappingActiveBookings(1, {
    locationId: 2,
    serviceId: null,
    startsAt: "2026-06-23T08:00:00.000Z",
    endsAt: "2026-06-23T09:30:00.000Z"
  });

  assert.equal(count, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /FROM booking_bundle_items\s+INNER JOIN bookings ON bookings\.id = booking_bundle_items\.booking_id/s);
  assert.match(calls[0].query, /\(\$3::bigint IS NULL OR booking_bundle_items\.service_id = \$3::bigint\)/);
  assert.deepEqual(calls[0].params, [1, 2, null, ["pending", "confirmed", "rescheduled"], "2026-06-23T08:00:00.000Z", "2026-06-23T09:30:00.000Z", null]);
});


test("booking reads retain validated decimal BIGINT identity without rounding", async () => {
  const calls = [];
  const client = {query:async (_sql,params) => { calls.push(params); return {rows:[]}; }};
  const repository = requireWithMocks("../src/repositories/bookings.js", {"../config/db":{pool:client}});
  const id = '9007199254740993';
  await repository.findBookingById(id);
  await repository.findBookingByIdForUpdate(id,{client});
  assert.deepEqual(calls,[[id],[id]]);
  await assert.rejects(repository.findBookingById(Number(id)),{statusCode:400});
  await assert.rejects(repository.findBookingById('9223372036854775808'),{statusCode:400});
  assert.equal(calls.length,2);
});


test("check-in business and branch rereads retain BIGINT scope parameters", async () => {
  const id='9007199254740993';
  const calls=[];
  const client={query:async (_sql,params) => {calls.push(params); return {rows:[]};}};
  const tenantRepository=requireWithMocks("../src/repositories/tenants.js", {"../config/db":{pool:client}});
  const locationRepository=requireWithMocks("../src/repositories/storeLocations.js", {"../config/db":{pool:client}});
  await tenantRepository.findTenantById(id,{client});
  await locationRepository.findLocationById(id,{client});
  assert.deepEqual(calls,[[id],[id]]);
});


test("vendor status filters apply equally to count and paginated rows", async () => {
  const cases = [
    { options: { hideNonActive: true }, expected: /bookings.status IN \('pending', 'confirmed', 'rescheduled'\)/, expiry: /bookings.expired_at IS NULL/ },
    { options: { status: "expired" }, expected: /bookings.expired_at IS NOT NULL/ },
    { options: { status: "missed" }, expected: /bookings.status = \$3/, expiry: /bookings.expired_at IS NULL/, parameter: "missed" },
    { options: { status: "canceled", hideNonActive: true }, expected: /bookings.status = \$3/, expiry: /bookings.expired_at IS NULL/, parameter: "canceled" },
    { options: {}, expected: /bookings.tenant_id = \$1/ }
  ];
  for (const { options, expected, expiry, parameter } of cases) {
    const calls = [];
    const repository = requireWithMocks("../src/repositories/bookings.js", {
      "../config/db": { pool: { query: async (query, params) => {
        calls.push({ query: String(query), params });
        return { rows: /SELECT COUNT/.test(query) ? [{ count: 12 }] : [] };
      } } }
    });
    const result = await repository.listBookingsForTenant(7, { locationId: 9, page: 2, pageSize: 10, ...options });
    assert.equal(result.totalItems, 12);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.match(call.query, expected);
      assert.deepEqual(call.params.slice(0, 2), [7, 9]);
      if (expiry) assert.match(call.query, expiry);
      if (parameter) assert.equal(call.params[2], parameter);
      if (options.status || !options.hideNonActive) assert.doesNotMatch(call.query, /bookings.status IN/);
      if (!options.status && !options.hideNonActive) assert.doesNotMatch(call.query, /bookings.expired_at IS/);
    }
    assert.deepEqual(calls[1].params.slice(-2), [10, 10]);
  }
});

test("vendor booking overlap filtering is opt-in, location-local and applied to count and rows", async () => {
  const calls = [];
  const repository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": { pool: { query: async (query, params) => {
      calls.push({ query: String(query), params });
      return { rows: /SELECT COUNT/.test(query) ? [{ count: 0 }] : [] };
    } } }
  });
  await repository.listBookingsForTenant(7, { locationId: 9, page: 1, pageSize: 100, scheduledDateFrom: "2026-03-08", scheduledDateTo: "2026-03-08", overlapDates: true });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.query, /scheduled_start_at AT TIME ZONE store_locations\.timezone\) < \(\$4::date \+ INTERVAL '1 day'\)/);
    assert.match(call.query, /scheduled_end_at AT TIME ZONE store_locations\.timezone\) > \$3::date/);
    assert.deepEqual(call.params.slice(0, 4), [7, 9, "2026-03-08", "2026-03-08"]);
  }
});

test("advanced vendor booking filters bind parameters for count and rows before stable pagination", async () => {
  const calls = [];
  const repository = requireWithMocks("../src/repositories/bookings.js", {
    "../config/db": { pool: { query: async (query, params) => {
      calls.push({ query: String(query), params });
      return { rows: /SELECT COUNT/.test(query) ? [{ count: 41 }] : [] };
    } } }
  });
  const result = await repository.listBookingsForTenant(7, {
    locationId: 9, page: 2, pageSize: 15, status: "completed", statuses: ["canceled", "expired"],
    paymentStatuses: ["refunded", "paid"], checkedIn: false, hasReceipt: true,
    search: "BKG", sort: "customer", direction: "desc"
  });
  assert.equal(result.totalItems, 41);
  const filters = [7, 9, ["canceled"], ["refunded", "paid"], "%BKG%"];
  assert.deepEqual(calls.map(call => call.params), [filters, [...filters, 15, 15]]);
  for (const { query } of calls) {
    assert.match(query, /bookings.tenant_id = \$1 AND bookings.location_id = \$2/);
    assert.match(query, /\(bookings.expired_at IS NULL AND bookings.status = ANY\(\$3::text\[\]\)\) OR bookings.expired_at IS NOT NULL/);
    assert.match(query, /bookings.payment_status = ANY\(\$4::text\[\]\) AND bookings.checked_in_at IS NULL AND NULLIF\(bookings.payment_proof_object_key, ''\) IS NOT NULL/);
    assert.match(query, /bookings.reference ILIKE \$5/);
  }
  assert.match(calls[1].query, /ORDER BY\s+LOWER\(bookings.customer_name\) DESC,\s+bookings.created_at ASC,\s+bookings.id ASC\s+LIMIT \$6 OFFSET \$7/);
});

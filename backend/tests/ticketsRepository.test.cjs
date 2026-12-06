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
      const cacheKeys = new Set([
        resolvedDependency,
        resolvedDependency.replace(/\.ts$/, ""),
        resolvedDependency.replace(/\.js$/, ""),
        `${resolvedDependency}.js`,
        `${resolvedDependency}.ts`
      ]);

      for (const cacheKey of cacheKeys) {
        originals.set(cacheKey, require.cache[cacheKey]);
        require.cache[cacheKey] = {
          id: cacheKey,
          filename: cacheKey,
          loaded: true,
          exports: mockExports
        };
      }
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

function createQueryClient(rows = []) {
  const calls = [];

  return {
    calls,
    client: {
      query: async (query, params) => {
        calls.push({ query, params });
        return { rows };
      }
    }
  };
}

test("history includes interrupted and expired tickets within the selected branch and day", async () => {
  const { calls, client } = createQueryClient([
    { id: 21, status: "unserved", service_outcome: "interrupted" },
    { id: 22, status: "expired" }
  ]);
  const repository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });
  const history = await repository.listHistoryTickets(1, { client, locationId: 10, dateKey: "20261015", limit: 50 });
  assert.deepEqual(history.map(ticket => [ticket._id, ticket.status]), [["21", "unserved"], ["22", "expired"]]);
  assert.deepEqual(calls[0].params, [1, ["served", "skipped", "cancelled", "unserved", "expired"], 50, 10, "20261015"]);
  assert.match(calls[0].query, /status = ANY\(\$2::text\[\]\)/);
  assert.match(calls[0].query, /location_id = \$4/);
  assert.match(calls[0].query, /date_key = \$5/);
});

test("tickets repository orders ready tickets first, then carry-over, recovery, checked-in booking, and normal", async () => {
  const { calls, client } = createQueryClient();
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  await ticketsRepository.listWaitingTickets(1, {
    client,
    locationId: 2,
    dateKey: "20260606",
    limit: 5
  });

  assert.equal(calls.length, 1);
  assert.match(
    calls[0].query.replace(/\s+/g, " "),
    /ORDER BY CASE WHEN EXISTS \( SELECT 1 FROM bookings WHERE bookings.queue_ticket_id = tickets.id AND bookings.tenant_id = tickets.tenant_id AND bookings.location_id = tickets.location_id AND \(bookings.scheduled_start_at IS NULL OR bookings.checked_in_at IS NULL OR bookings.checked_in_at > clock_timestamp\(\) OR bookings.checked_in_at < bookings.scheduled_start_at - interval '15 minutes' OR bookings.scheduled_start_at > clock_timestamp\(\) \+ interval '15 minutes'\) \) THEN 1 ELSE 0 END ASC, CASE service_priority_band WHEN 'carry_over' THEN 0 WHEN 'recovery' THEN 1 WHEN 'checked_in_booking' THEN 2 ELSE 3 END ASC, carry_over_count DESC, COALESCE\(\(SELECT a\.station_waiting_at[\s\S]*?tickets\.created_at\) ASC,\s*COALESCE\(\(SELECT a\.station_queue_sequence[\s\S]*?tickets\.sequence\) ASC/
  );
  assert.deepEqual(calls[0].params, [1, 2, "20260606", 5]);
});

test("tickets repository includes the linked customer's display name in queue reads", async () => {
  const { calls, client } = createQueryClient([
    {
      id: 7,
      tenant_id: 1,
      location_id: 2,
      user_id: 11,
      ticket_number: "DMO-007",
      customer_name: "Doreen Mills",
      customer_display_name: "Maldita",
      status: "waiting"
    }
  ]);
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  const [ticket] = await ticketsRepository.listWaitingTickets(1, {
    client,
    locationId: 2,
    dateKey: "20260731"
  });

  assert.equal(ticket.customerDisplayName, "Maldita");
  assert.match(calls[0].query, /users\.display_name/);
});

test("mobile ticket reads scope sandbox data and use a stable cursor", async () => {
  const { calls, client } = createQueryClient([]);
  const repository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });
  await repository.listMobileTicketsForUser(11, {
    client,
    environment: "sandbox",
    view: "history",
    cursor: { createdAt: "2026-09-16T00:00:00.000Z", id: "7" },
    limit: 10
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /developer_project_id IS NOT NULL/);
  assert.match(calls[0].query, /developer_environment = 'sandbox'/);
  assert.doesNotMatch(calls[0].query, /customer_email|customer_phone/);
  assert.match(calls[0].query, /status NOT IN \('waiting', 'called', 'skipped', 'pending_carry_over'\)/);
  assert.match(calls[0].query, /\(tickets\.created_at, tickets\.id\) < \(\$2, \$3\)/);
  assert.deepEqual(calls[0].params, [11, "2026-09-16T00:00:00.000Z", 7, 11]);
});

test("tickets repository includes the linked customer's display name in ticket lookups", async () => {
  const { calls, client } = createQueryClient([
    {
      id: 8,
      tenant_id: 1,
      location_id: 2,
      user_id: 12,
      ticket_number: "VD002",
      lookup_code: "11F7E486",
      customer_name: "Alex Boyer",
      customer_display_name: "LexBoy",
      status: "waiting"
    }
  ]);
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  const ticket = await ticketsRepository.findTicketByTenantAndLookupCode(
    1,
    "11F7E486",
    { client }
  );

  assert.equal(ticket.customerDisplayName, "LexBoy");
  assert.equal(ticket.linkedBookingEstimation, null);
  assert.equal(ticket.linkedBookingReference, null);
  assert.match(calls[0].query, /users\.display_name/);
});

test("ticket lookup reads the linked booking's text ID alongside its public reference", async () => {
  const bookingId = "9007199254740993";
  const { calls, client } = createQueryClient([{ id: 8, tenant_id: 1, location_id: 2, linked_booking_estimation: { id: bookingId, reference: "BK-123" } }]);
  const repository = requireWithMocks("../src/repositories/tickets.js", { "../config/db": { pool: client } });
  const ticket = await repository.findTicketByTenantAndLookupCode(1, "LOOKUP", { client });

  assert.equal(ticket.linkedBookingReference, "BK-123");
  assert.equal(ticket.linkedBookingEstimation.id, bookingId);
  assert.match(calls[0].query, /'id', bookings\.id::text/);
  assert.match(calls[0].query, /bookings\.queue_ticket_id = tickets\.id/);
  assert.match(calls[0].query, /bookings\.tenant_id = tickets\.tenant_id/);
  assert.match(calls[0].query, /bookings\.location_id = tickets\.location_id/);
});

test("tickets repository calls checked-in booking tickets before normal tickets", async () => {
  const { calls, client } = createQueryClient();
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  await ticketsRepository.callNextWaitingTicket(1, {
    client,
    locationId: 2,
    serviceCounterId: 3,
    dateKey: "20260606"
  });

  assert.equal(calls.length, 1);
  assert.match(
    calls[0].query,
    /ORDER BY CASE service_priority_band WHEN 'carry_over' THEN 0 WHEN 'recovery' THEN 1 WHEN 'checked_in_booking' THEN 2 ELSE 3 END ASC, carry_over_count DESC, COALESCE\(\(SELECT a\.station_waiting_at[\s\S]*?tickets\.created_at\) ASC,\s*COALESCE\(\(SELECT a\.station_queue_sequence[\s\S]*?tickets\.sequence\) ASC/
  );
  assert.deepEqual(calls[0].params, [1, 2, 3, "20260606"]);
});

test("tickets repository applies carried-over filters for overflow and history views", async () => {
  const { calls, client } = createQueryClient();
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  await ticketsRepository.listWaitingTickets(1, {
    client,
    locationId: 2,
    dateKey: "20260607",
    onlyCarriedOver: true
  });

  await ticketsRepository.listWaitingTickets(1, {
    client,
    locationId: 2,
    dateKey: "20260607",
    excludeCarriedOver: true
  });

  assert.match(calls[0].query, /AND \(carried_over_at IS NOT NULL OR COALESCE\(carry_over_count, 0\) > 0\)/);
  assert.match(calls[1].query, /AND carried_over_at IS NULL AND COALESCE\(carry_over_count, 0\) = 0/);
});

test("tickets repository lists unexpired tickets waiting for carry-over activation", async () => {
  const { calls, client } = createQueryClient([
    {
      id: 9,
      tenant_id: 1,
      location_id: 2,
      lookup_code: "3912FF7E",
      ticket_number: "VD002",
      customer_name: "Alex Boyer",
      status: "pending_carry_over",
      carry_over_expires_at: "2026-08-07T17:00:06.389Z"
    }
  ]);
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  const [ticket] = await ticketsRepository.listPendingCarryOverTickets(1, {
    client,
    locationId: 2,
    limit: 50
  });

  assert.equal(ticket.lookupCode, "3912FF7E");
  assert.match(calls[0].query, /status = 'pending_carry_over'/);
  assert.match(calls[0].query, /carry_over_consumed = FALSE/);
  assert.match(calls[0].query, /carry_over_expires_at > NOW\(\)/);
  assert.match(calls[0].query, /ORDER BY pending_carry_over_since ASC, id ASC/);
  assert.deepEqual(calls[0].params, [1, 2, 50]);
});

test("customer account ticket history is isolated by linked user ownership", async () => {
  const calls = [];
  const client = {
    query: async (query, params) => {
      calls.push({ query, params });
      if (/SELECT COUNT\(\*\)/.test(query)) {
        return { rows: [{ count: 1 }] };
      }
      return {
        rows: [
          {
            id: 7,
            tenant_id: 1,
            tenant_name: "Demo Tenant",
            tenant_slug: "demo",
            location_id: 2,
            location_name: "Main Branch",
            location_slug: "main",
            user_id: 11,
            ticket_number: "DMO-007",
            sequence: 7,
            date_key: "20260606",
            queue_date_key: "20260606",
            lookup_code: "ABC123",
            customer_name: "Pat",
            customer_email: "pat@example.com",
            customer_phone: "09170000000",
            notify_by_email: true,
            notify_by_sms: false,
            join_channel: "online",
            status: "waiting",
            notes: null,
            notified_almost_there_at: null,
            notified_called_at: null,
            called_at: null,
            served_at: null,
            skipped_at: null,
            cancelled_at: null,
            unserved_at: null,
            carried_over_at: null,
            carry_over_count: 0,
            service_priority_band: "normal",
            rejoin_deadline_at: null,
            created_at: new Date("2026-06-06T02:00:00.000Z"),
            updated_at: new Date("2026-06-06T02:00:00.000Z")
          }
        ]
      };
    }
  };
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  const result = await ticketsRepository.listTicketsForCustomerAccount(
    { _id: 11, email: "pat@example.com", phone: "09170000000" },
    {
      pageSize: 5,
      offset: 10
    }
  );

  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /SELECT COUNT\(\*\)/);
  assert.match(calls[0].query, /WHERE tickets\.user_id = \$1/);
  assert.doesNotMatch(calls[0].query, /customer_email|customer_phone/);
  assert.deepEqual(calls[0].params, [11]);
  assert.match(calls[1].query, /WHERE tickets\.user_id = \$1/);
  assert.doesNotMatch(calls[1].query, /customer_email|customer_phone/);
  assert.match(calls[1].query, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(calls[1].params, [11, 5, 10]);
  assert.equal(result.totalItems, 1);
  assert.equal(result.tickets[0].ticketNumber, "DMO-007");
});

test("claiming a ticket cannot replace an existing account owner", async () => {
  const { calls, client } = createQueryClient();
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  await ticketsRepository.claimTicketForUser(7, 11, { client });

  assert.match(calls[0].query, /WHERE id = \$1\s+AND user_id IS NULL/);
  assert.deepEqual(calls[0].params, [7, 11]);
});

test("tickets repository records customer confirmation without changing called status", async () => {
  const confirmedAt = new Date("2026-08-09T03:00:00.000Z");
  const { calls, client } = createQueryClient([
    {
      id: 7,
      tenant_id: 1,
      location_id: 2,
      ticket_number: "P007",
      lookup_code: "ABCD1234",
      customer_name: "Pat",
      status: "called",
      customer_confirmed_at: confirmedAt
    }
  ]);
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  const ticket = await ticketsRepository.confirmCurrentCalledTicket(1, 7, {
    client,
    locationId: 2,
    dateKey: "20260809"
  });

  assert.match(calls[0].query, /customer_confirmed_at = COALESCE\(customer_confirmed_at, clock_timestamp\(\)\)/);
  assert.match(calls[0].query, /AND status = 'called'/);
  assert.doesNotMatch(calls[0].query, /SET status =/);
  assert.deepEqual(calls[0].params, [7, 1, 2, "20260809"]);
  assert.equal(ticket.status, "called");
  assert.equal(ticket.customerConfirmedAt, confirmedAt);
});

test("tickets repository restores skipped tickets into the requested priority band", async () => {
  const { calls, client } = createQueryClient([
    {
      id: 7,
      tenant_id: 1,
      location_id: 2,
      user_id: null,
      service_counter_id: null,
      ticket_number: "P007",
      sequence: 7,
      date_key: "20260606",
      queue_date_key: "20260606",
      lookup_code: "ABC123",
      customer_name: "Pat",
      customer_email: "pat@example.com",
      customer_phone: "09170000000",
      notify_by_email: true,
      notify_by_sms: false,
      join_channel: "online",
      status: "waiting",
      notes: null,
      notified_almost_there_at: null,
      notified_called_at: null,
      called_at: null,
      served_at: null,
      skipped_at: null,
      cancelled_at: null,
      unserved_at: null,
      carried_over_at: null,
      carry_over_count: 0,
      service_priority_band: "recovery",
      rejoin_deadline_at: null,
      created_at: new Date("2026-06-06T02:00:00.000Z"),
      updated_at: new Date("2026-06-06T02:00:00.000Z")
    }
  ]);
  const ticketsRepository = requireWithMocks("../src/repositories/tickets.js", {
    "../config/db": { pool: client }
  });

  await ticketsRepository.restoreSkippedTicket(1, 7, {
    client,
    locationId: 2
  });
  await ticketsRepository.restoreSkippedTicket(1, 7, {
    client,
    locationId: 2,
    servicePriorityBand: "normal"
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /service_priority_band = \$4/);
  assert.deepEqual(calls[0].params, [1, 2, 7, "recovery"]);
  assert.deepEqual(calls[1].params, [1, 2, 7, "normal"]);
});

test("customer stats count all owned tickets independently of pagination", async () => {
  const client = { query: async (query, params) => {
    assert.match(query, /COUNT\(\*\)::int AS joined/);
    assert.match(query, /FILTER \(WHERE status = 'served'\)/);
    assert.match(query, /WHERE user_id = \$1/);
    assert.doesNotMatch(query, /LIMIT|OFFSET|customer_email|customer_phone/);
    assert.deepEqual(params, [11]);
    return { rows: [{ joined: 75, served: 1 }] };
  } };
  const repository = requireWithMocks("../src/repositories/tickets.js", { "../config/db": { pool: client } });
  assert.deepEqual(await repository.getCustomerTicketStats(11), { joined: 75, served: 1 });
});

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { normalizePhilippineMobileNumber } = require("../src/utils/phone.js");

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
      // Try the next candidate.
    }
  }

  throw new Error(`Unable to resolve mock path: ${requestPath}`);
}

function requireWithMocks(targetPath, mocks) {
  const fixture = require('./helpers/maintenanceFixture.cjs');
  mocks = { '../config/db': fixture.database, './platformMaintenanceService': fixture.maintenance, ...mocks };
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

test("booking OTP request and verify returns a server-side booking verification token", async () => {
  const otps = new Map();
  const sentEmails = [];
  const bookingOtpService = requireWithMocks("../src/services/bookingOtpService.js", {
    "../config/env": { jwtSecret: "test-secret" },
    "../config/db": {
      withTransaction: async (callback) => callback({ query: async () => ({ rows: [require('./helpers/maintenanceFixture.cjs').row] }) })
    },
    "../repositories/bookingOtps": {
      createOtp: async (data) => {
        const otp = {
          _id: "1",
          tenantId: String(data.tenantId),
          codeHash: data.codeHash,
          deliveryChannel: data.deliveryChannel,
          deliveryTarget: data.deliveryTarget,
          payload: data.payload,
          expiresAt: data.expiresAt,
          verifiedAt: null,
          verificationTokenHash: null,
          consumedAt: null,
          createdAt: new Date("2026-07-06T00:00:00.000Z"),
          updatedAt: new Date("2026-07-06T00:00:00.000Z")
        };
        otps.set(otp._id, otp);
        return otp;
      },
      findOtpByIdForUpdate: async (otpId) => otps.get(String(otpId)) || null,
      markOtpVerified: async (otpId, data) => {
        const otp = otps.get(String(otpId));
        const updated = {
          ...otp,
          verifiedAt: new Date("2026-07-06T00:02:00.000Z"),
          verificationTokenHash: data.verificationTokenHash
        };
        otps.set(String(otpId), updated);
        return updated;
      }
    },
    "./notificationService": {
      sendEmail: async (email) => {
        sentEmails.push(email);
      },
      sendSms: async () => {}
    }
  });

  const tenant = { _id: "tenant-1", name: "Demo Tenant" };
  const otp = await bookingOtpService.requestBookingOtp({
    tenant,
    payload: {
      tenantSlug: "demo",
      locationSlug: "main",
      serviceSlug: "consultation",
      scheduledStartAt: "2026-07-06T01:00:00.000Z",
      bookingQuantity: 2,
      customerName: "Customer One",
      customerEmail: "customer@example.com",
      customerPhone: "09171234567"
    }
  });

  assert.equal(otp.otpId, "1");
  assert.equal(otps.get("1").payload.bookingQuantity, 2);
  assert.equal(sentEmails.length, 1);
  const code = sentEmails[0].text.match(/\b\d{6}\b/)[0];

  const verified = await bookingOtpService.verifyBookingOtp({
    tenant,
    otpId: otp.otpId,
    code
  });

  assert.equal(verified.verified, true);
  assert.equal(typeof verified.bookingVerificationToken, "string");
  assert.equal(verified.bookingVerificationToken.length, 64);
  assert.equal(verified.contactVerificationChannel, "email");
});

test("philippine phone normalization converts common international and local forms", () => {
  assert.equal(normalizePhilippineMobileNumber("+639171234567"), "09171234567");
  assert.equal(normalizePhilippineMobileNumber("9171234567"), "09171234567");
  assert.equal(normalizePhilippineMobileNumber("09171234567"), "09171234567");
});

test("verified V4 OTP retains its trusted server quote for booking submission", async () => {
  const previousEnabled = process.env.BOOKING_SELECTION_V4_ENABLED;
  process.env.BOOKING_SELECTION_V4_ENABLED = "1";
  const serverPriceQuote = { contractVersion: 4, catalogVersion: "a".repeat(64), currency: "PHP", totalCents: 270000, lines: [] };
  const bookingOtpService = requireWithMocks("../src/services/bookingOtpService.js", {
    "../repositories/bookingOtps": {
      findVerifiedTokenForUpdate: async () => ({
        _id: "verified-v4", tenantId: "tenant-1", verifiedAt: new Date(),
        expiresAt: new Date(Date.now() + 60000), consumedAt: null,
        payload: {
          tenantSlug: "demo", locationSlug: "main", serviceSlug: "court", scheduledStartAt: "2026-11-30T10:00:00.000Z",
          selectionContractVersion: 4, catalogVersion: "a".repeat(64), serviceSelections: [{
            serviceSelectionId: "service", serviceId: "27", resources: [{
              resourceSelectionId: "court", resourceMemberId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              quantity: 1, durationCount: 3, durationVersion: "b".repeat(64), extras: []
            }]
          }],
          customerName: "Customer", customerEmail: "customer@example.com", serverPriceQuote
        }
      })
    },
  });
  try {
    const verified = await bookingOtpService.getVerifiedBookingPayload({ tenant: { _id: "tenant-1" }, token: "trusted-token" });
    assert.deepEqual(verified.payload.serverPriceQuote, serverPriceQuote);
    assert.equal(verified.payload.selectionContractVersion, 4);
  } finally {
    if (previousEnabled === undefined) delete process.env.BOOKING_SELECTION_V4_ENABLED;
    else process.env.BOOKING_SELECTION_V4_ENABLED = previousEnabled;
  }
});

test("V4 OTP rechecks booking readiness and price inside the insert transaction before delivery", async () => {
  const previousEnabled = process.env.BOOKING_SELECTION_V4_ENABLED;
  process.env.BOOKING_SELECTION_V4_ENABLED = "1";
  const events = [];
  let ready = true;
  let turnUnreadyOnScopeResolution = true;
  const client = { transaction: true, query: async () => ({ rows: [require('./helpers/maintenanceFixture.cjs').row] }) };
  const quote = { contractVersion: 4, catalogVersion: "a".repeat(64), currency: "PHP", totalCents: 35000, lines: [] };
  const v4Mock = {
    assertEnabled: () => {},
    sanitizePublicSelections: selections => selections,
    resolvePublicScope: async () => {
      if (turnUnreadyOnScopeResolution) ready = false;
      return { tenantId: "6", locationId: "6" };
    },
    quote: async (usedClient) => {
      assert.equal(usedClient, client);
      events.push("quote");
      if (!ready) throw Object.assign(new Error("Service setup changed"), { code: "BOOKING_V4_NOT_ENABLED", statusCode: 409 });
      return quote;
    }
  };
  const service = requireWithMocks("../src/services/bookingOtpService.js", {
    "../config/env": { jwtSecret: "test-secret" },
    "../config/db": {
      pool: { transaction: false },
      withTransaction: async (callback) => {
        events.push("transaction:start");
        try {
          const result = await callback(client);
          events.push("transaction:commit");
          return result;
        } catch (error) {
          events.push("transaction:rollback");
          throw error;
        }
      }
    },
    "./bookingSelectionServiceV4": v4Mock,
    "../repositories/bookingOtps": {
      createOtp: async (input, options) => {
        assert.equal(options.client, client);
        assert.deepEqual(input.payload.serverPriceQuote, quote);
        events.push("otp:insert");
        return { _id: "otp-1", createdAt: new Date(), expiresAt: input.expiresAt,
          deliveryChannel: input.deliveryChannel, deliveryTarget: input.deliveryTarget };
      }
    },
    "./notificationService": {
      sendEmail: async () => { events.push("email:send"); },
      sendSms: async () => { throw Error("Unexpected SMS"); }
    }
  });
  const request = { tenant: { _id: "6", slug: "berdugo", name: "Berdugo" }, payload: {
    tenantSlug: "berdugo", locationSlug: "main", serviceSlug: "signature-skin-fade",
    scheduledStartAt: "2030-12-01T10:00:00.000Z", customerName: "Customer", customerEmail: "customer@example.com",
    selectionContractVersion: 4, catalogVersion: "a".repeat(64), serviceSelections: []
  } };
  const v4Path = require.resolve("../src/services/bookingSelectionServiceV4.js");
  const previousV4 = require.cache[v4Path];
  require.cache[v4Path] = { id: v4Path, filename: v4Path, loaded: true, exports: v4Mock };
  try {
    await assert.rejects(service.requestBookingOtp(request), { code: "BOOKING_V4_NOT_ENABLED" });
    assert.deepEqual(events, ["transaction:start", "quote", "transaction:rollback"]);
    events.length = 0;
    turnUnreadyOnScopeResolution = false;
    ready = true;
    await service.requestBookingOtp(request);
    assert.deepEqual(events, ["transaction:start", "quote", "otp:insert", "transaction:commit", "email:send"]);
  } finally {
    if (previousV4) require.cache[v4Path] = previousV4;
    else delete require.cache[v4Path];
    if (previousEnabled === undefined) delete process.env.BOOKING_SELECTION_V4_ENABLED;
    else process.env.BOOKING_SELECTION_V4_ENABLED = previousEnabled;
  }
});

test("booking OTP service rejects invalid payloads, resend cooldowns, and verification mismatches", async () => {
  const crypto = require("node:crypto");
  const originalRandomInt = crypto.randomInt;
  const originalRandomBytes = crypto.randomBytes;
  const originalNow = Date.now;
  Date.now = () => Date.parse("2026-07-06T00:00:00.000Z");
  crypto.randomInt = () => 123456;
  crypto.randomBytes = () => Buffer.from("a".repeat(32), "hex");

  const otps = new Map();
  const bookingOtpService = requireWithMocks("../src/services/bookingOtpService.js", {
    "../config/env": { jwtSecret: "test-secret" },
    "../config/db": {
      withTransaction: async (callback) => callback({ query: async () => ({ rows: [require('./helpers/maintenanceFixture.cjs').row] }) })
    },
    "../repositories/bookingOtps": {
      createOtp: async (data) => {
        const otp = {
          _id: "2",
          tenantId: String(data.tenantId),
          codeHash: data.codeHash,
          deliveryChannel: data.deliveryChannel,
          deliveryTarget: data.deliveryTarget,
          payload: data.payload,
          expiresAt: data.expiresAt,
          verifiedAt: null,
          verificationTokenHash: null,
          consumedAt: null,
          createdAt: new Date("2026-07-06T00:00:00.000Z"),
          updatedAt: new Date("2026-07-06T00:00:00.000Z")
        };
        otps.set(otp._id, otp);
        return otp;
      },
      findOtpById: async (otpId) => otps.get(String(otpId)) || null,
      findOtpByIdForUpdate: async (otpId) => otps.get(String(otpId)) || null,
      markOtpVerified: async (otpId, data) => {
        const otp = otps.get(String(otpId));
        const updated = {
          ...otp,
          verifiedAt: new Date("2026-07-06T00:02:00.000Z"),
          verificationTokenHash: data.verificationTokenHash
        };
        otps.set(String(otpId), updated);
        return updated;
      },
      findVerifiedTokenForUpdate: async () => ({
        _id: "2",
        tenantId: "tenant-1",
        payload: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingQuantity: 2,
          customerName: "Customer One",
          customerEmail: "customer@example.com",
          customerPhone: "09171234567",
          notifyBySms: false,
          notes: ""
        },
        verifiedAt: new Date("2026-07-06T00:02:00.000Z"),
        deliveryChannel: "email",
        consumedAt: null,
        expiresAt: new Date("2026-07-06T00:20:00.000Z")
      }),
      markTokenConsumed: async () => {}
    },
    "./notificationService": {
      sendEmail: async () => {},
      sendSms: async () => {}
    }
  });

  try {
    await assert.rejects(
      () => bookingOtpService.requestBookingOtp({
        tenant: { _id: "tenant-1", name: "Demo Tenant" },
        payload: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingQuantity: 25,
          customerName: "Customer One",
          customerEmail: "customer@example.com",
          customerPhone: "09171234567"
        }
      }),
      (error) => error.statusCode === 400
    );

    await assert.rejects(
      () => bookingOtpService.requestBookingOtp({
        tenant: { _id: "tenant-1", name: "Demo Tenant" },
        payload: {
          tenantSlug: "demo",
          locationSlug: "main",
          serviceSlug: "consultation",
          scheduledStartAt: "2026-07-06T01:00:00.000Z",
          bookingQuantity: 1,
          customerName: "Customer One",
          customerEmail: "",
          customerPhone: ""
        },
        channel: "sms"
      }),
      (error) => error.statusCode === 400
    );

    const otp = await bookingOtpService.requestBookingOtp({
      tenant: { _id: "tenant-1", name: "Demo Tenant" },
      payload: {
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: "2026-07-06T01:00:00.000Z",
        bookingQuantity: 1,
        customerName: "Customer One",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567"
      }
    });

    await assert.rejects(
      () => bookingOtpService.resendBookingOtp({ tenant: { _id: "tenant-1" }, otpId: otp.otpId }),
      (error) => error.statusCode === 429
    );

    await assert.rejects(
      () => bookingOtpService.verifyBookingOtp({ tenant: { _id: "tenant-1" }, otpId: otp.otpId, code: "12" }),
      (error) => error.statusCode === 400
    );

    await assert.rejects(
      () => bookingOtpService.verifyBookingOtp({ tenant: { _id: "tenant-1" }, otpId: otp.otpId, code: "999999" }),
      (error) => error.statusCode === 400
    );

    const verifiedPayload = await bookingOtpService.getVerifiedBookingPayload({
      tenant: { _id: "tenant-1" },
      token: "verified-token"
    });

    assert.equal(verifiedPayload.otpId, "2");
    assert.equal(verifiedPayload.payload.bookingQuantity, 2);

    await assert.rejects(
      () => bookingOtpService.getVerifiedBookingPayload({ tenant: { _id: "tenant-2" }, token: "verified-token" }),
      (error) => error.statusCode === 400
    );
  } finally {
    Date.now = originalNow;
    crypto.randomInt = originalRandomInt;
    crypto.randomBytes = originalRandomBytes;
  }
});

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");

function buildAsyncHandlerMock() {
  return (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function buildAuthMock(options = {}) {
  return {
    authenticate(req, _res, next) {
      req.user = {
        _id: "user-1",
        name: "Customer One",
        username: "customer_one",
        email: "customer@example.com",
        phone: "09171234567",
        emailVerified: true,
        mfaEnabled: false,
        mfaRequired: false,
        ...(options.user || {})
      };
      next();
    },
    assertTenantPermission: options.assertTenantPermission || (() => {})
  };
}

function buildErrorHandlerMock() {
  return (error, _req, res, _next) => {
    res.status(error.statusCode || 500).json({
      message: error.message || "Unexpected server error."
    });
  };
}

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

function buildFutureManilaSlot(weeksAhead = 1, weekday = 1, hour = 10, minute = 0) {
  const now = new Date();
  const manilaNow = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const currentWeekday = manilaNow.getUTCDay();
  const daysUntilWeekday = (7 + weekday - currentWeekday) % 7 || 7;
  const targetManila = new Date(manilaNow);

  targetManila.setUTCDate(manilaNow.getUTCDate() + daysUntilWeekday + (weeksAhead - 1) * 7);
  targetManila.setUTCHours(hour, minute, 0, 0);

  return new Date(targetManila.getTime() - 8 * 60 * 60 * 1000).toISOString();
}

function requireWithMocks(targetPath, mocks) {
  mocks = { '../services/platformMaintenanceService': require('./helpers/maintenanceFixture.cjs').maintenance, ...mocks };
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

async function startServer(router, basePath) {
  const app = express();
  app.use(express.json());
  app.use(basePath, router);
  app.use(buildErrorHandlerMock());

  const server = await new Promise((resolve) => {
    const nextServer = app.listen(0, () => resolve(nextServer));
  });

  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}${basePath}`
  };
}

async function stopServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

test("customer can reach the self-service account deletion options endpoint", async () => {
  const previousFlag = process.env.ACCOUNT_DELETION_ENABLED;
  process.env.ACCOUNT_DELETION_ENABLED = "true";
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": {
      authenticate(req, _res, next) {
        req.user = { _id: "customer-delete-1", roles: ["customer"], passwordHash: "hash" };
        req.auth = { session: { authMethod: "password", primaryAuthenticatedAt: new Date() } };
        next();
      },
      assertTenantPermission: () => {}
    },
    "../middleware/asyncHandler": buildAsyncHandlerMock()
  });
  const { server, baseUrl } = await startServer(router, "/api/account");
  try {
    const response = await fetch(`${baseUrl}/deletion-options`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { passwordRequired: true });
  } finally {
    await stopServer(server);
    if (previousFlag === undefined) delete process.env.ACCOUNT_DELETION_ENABLED;
    else process.env.ACCOUNT_DELETION_ENABLED = previousFlag;
  }
});

test("customer account deletion request uses only the authenticated account", async () => {
  const previousFlag = process.env.ACCOUNT_DELETION_ENABLED;
  process.env.ACCOUNT_DELETION_ENABLED = "true";
  let requestInput;
  let sessionCleared = false;
  const deletionPath = require.resolve("../src/services/accountDeletionService");
  const browserSessionPath = require.resolve("../src/services/browserSessionService");
  const previousDeletion = require.cache[deletionPath];
  const previousBrowserSession = require.cache[browserSessionPath];
  require.cache[deletionPath] = {
    id: deletionPath,
    filename: deletionPath,
    loaded: true,
    exports: {
      requestDeletion: async (input) => {
        requestInput = input;
        return { status: "accepted", requestId: "request-1", dueAt: "2026-10-28T00:00:00.000Z" };
      }
    }
  };
  require.cache[browserSessionPath] = {
    id: browserSessionPath,
    filename: browserSessionPath,
    loaded: true,
    exports: { clearBrowserSession: () => { sessionCleared = true; } }
  };
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": {
      authenticate(req, _res, next) {
        req.user = { _id: "customer-delete-1", roles: ["customer"], passwordHash: "hash" };
        req.auth = { session: { authMethod: "password", primaryAuthenticatedAt: new Date() } };
        next();
      },
      assertTenantPermission: () => {}
    },
    "../middleware/asyncHandler": buildAsyncHandlerMock()
  });
  const { server, baseUrl } = await startServer(router, "/api/account");
  try {
    const response = await fetch(`${baseUrl}/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "current-password", userId: "another-user" })
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).requestId, "request-1");
    assert.equal(requestInput.userId, "customer-delete-1");
    assert.equal(requestInput.password, "current-password");
    assert.equal(sessionCleared, true);
  } finally {
    await stopServer(server);
    if (previousDeletion) require.cache[deletionPath] = previousDeletion;
    else delete require.cache[deletionPath];
    if (previousBrowserSession) require.cache[browserSessionPath] = previousBrowserSession;
    else delete require.cache[browserSessionPath];
    if (previousFlag === undefined) delete process.env.ACCOUNT_DELETION_ENABLED;
    else process.env.ACCOUNT_DELETION_ENABLED = previousFlag;
  }
});

test("customer account overview and history expose owned tickets only", async () => {
  const tickets = [
    {
      _id: "ticket-1",
      lookupCode: "ABC12345",
      ticketNumber: "DMO-001",
      customerConfirmedAt: "2026-10-09T04:00:00Z",
      serviceStartedAt: "2026-10-09T04:01:00Z",
      serviceEndedAt: "2026-10-09T04:10:00Z",
      serviceOutcome: "interrupted",
      tenantName: "Demo Tenant",
      tenantSlug: "demo",
      locationName: "Main",
      locationSlug: "main",
      status: "waiting",
      createdAt: "2026-06-19T01:00:00.000Z",
      updatedAt: "2026-06-19T01:05:00.000Z"
    }
  ];

  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock({
      user: { roles: ["customer", "platform_release_observer"] }
    }),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      getCustomerTicketStats: async () => ({ joined: 75, served: 1 }),
      listTicketsForCustomerAccount: async () => tickets
    },
    "../repositories/ratings": {
      getUserTrustAggregate: async () => ({ average: 4.4, count: 5 })
    },
    "../services/mfaFlowService": {
      getLoginMethods: async (user) => {
        assert.equal(user._id, "user-1");
        return ["totp", "recovery", "email"];
      }
    },
    "../services/mfaService": {
      userRequiresPrivilegedMfa: (user) => (user.roles || []).some((role) =>
        ["platform_admin", "platform_release_observer"].includes(role)
      )
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const overviewResponse = await fetch(`${baseUrl}/overview`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(overviewResponse.status, 200);
    const overview = await overviewResponse.json();
    assert.equal(overview.user.email, "customer@example.com");
    assert.equal(overview.user.mfaRequired, true);
    assert.equal(overview.user.totpMfaEnabled, true);
    assert.equal(overview.user.emailMfaEnabled, true);
    assert.equal(overview.trustRating, undefined);
    assert.deepEqual(overview.ticketStats, { joined: 75, served: 1 });
    assert.equal(overview.tickets.length, 1);
    assert.equal(overview.tickets[0].ticketNumber, "DMO-001");
    assert.equal(overview.tickets[0].serviceStartedAt, "2026-10-09T04:01:00Z");
    assert.equal(overview.tickets[0].customerConfirmedAt, "2026-10-09T04:00:00Z");
    assert.equal(overview.tickets[0].serviceEndedAt, "2026-10-09T04:10:00Z");
    assert.equal(overview.tickets[0].serviceOutcome, "interrupted");

    const historyResponse = await fetch(`${baseUrl}/history?limit=500`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(historyResponse.status, 200);
    const history = await historyResponse.json();
    assert.equal(history.tickets.length, 1);
    assert.equal(history.tickets[0].lookupCode, "ABC12345");
    assert.equal(history.tickets[0].serviceOutcome, "interrupted");
  } finally {
    await stopServer(server);
  }
});

test("customer can update profile name without changing username", async () => {
  const profileUpdates = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/users": {
      updateUser: async (userId, changes) => {
        profileUpdates.push({ userId, changes });
        return {
          _id: userId,
          name: changes.name,
          displayName: changes.displayName || "",
          username: "customer_one",
          email: "customer@example.com",
          phone: "09171234567",
          emailVerified: true,
          mfaEnabled: false,
          mfaRequired: false
        };
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/profile`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: "Bearer token" },
      body: JSON.stringify({
        name: "Customer Updated",
        displayName: "John S."
      })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.user.name, "Customer Updated");
    assert.equal(body.user.displayName, "John S.");
    assert.equal(body.user.username, "customer_one");
    assert.equal(body.success, true);
    assert.deepEqual(profileUpdates[0], {
      userId: "user-1",
      changes: {
        name: "Customer Updated",
        displayName: "John S."
      }
    });

    const invalidResponse = await fetch(`${baseUrl}/profile`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: "Bearer token" },
      body: JSON.stringify({
        name: ""
      })
    });
    assert.equal(invalidResponse.status, 400);
  } finally {
    await stopServer(server);
  }
});

test("customer can upload a public profile photo", async () => {
  const uploads = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../services/userAvatarUploadService": {
      uploadAvatar: async (input) => {
        uploads.push(input);
        return {
          avatarUrl: "https://cdn.example.test/user-avatars/users/user-1/avatar.png",
          user: {
            _id: "user-1",
            name: "Customer One",
            displayName: "",
            avatarUrl: "https://cdn.example.test/user-avatars/users/user-1/avatar.png",
            username: "customer_one",
            email: "customer@example.com",
            phone: "09171234567",
            emailVerified: true,
            mfaEnabled: false,
            mfaRequired: false
          }
        };
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/profile/avatar?fileName=portrait.png`, {
      method: "POST",
      headers: {
        Authorization: "Bearer token",
        "Content-Type": "image/png"
      },
      body: Buffer.from("avatar-image")
    });

    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.user.avatarUrl, "https://cdn.example.test/user-avatars/users/user-1/avatar.png");
    assert.equal(body.avatarUrl, body.user.avatarUrl);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].user._id, "user-1");
    assert.equal(uploads[0].fileName, "portrait.png");
    assert.equal(uploads[0].contentType, "image/png");
    assert.deepEqual(uploads[0].fileBuffer, Buffer.from("avatar-image"));
  } finally {
    await stopServer(server);
  }
});

test("customer can claim a ticket after registration when contact details match", async () => {
  const ticketClaims = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => [],
      findTicketByLookupCode: async (lookupCode) => ({
        _id: "ticket-1",
        lookupCode,
        ticketNumber: "DMO-001",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567",
        userId: null
      }),
      claimTicketForUser: async (ticketId, userId) => {
        ticketClaims.push({ ticketId, userId });
        return {
          _id: ticketId,
          lookupCode: "ABC12345",
          ticketNumber: "DMO-001",
          userId
        };
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/tickets/abc12345/claim`, {
      method: "POST",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.success, true);
    assert.equal(ticketClaims.length, 1);
    assert.deepEqual(ticketClaims[0], { ticketId: "ticket-1", userId: "user-1" });
  } finally {
    await stopServer(server);
  }
});

test("customer cannot claim a ticket when contact details do not match", async () => {
  const ticketClaims = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => [],
      findTicketByLookupCode: async (lookupCode) => ({
        _id: "ticket-1",
        lookupCode,
        ticketNumber: "DMO-001",
        customerEmail: "other@example.com",
        customerPhone: "09991234567",
        userId: null
      }),
      claimTicketForUser: async (ticketId, userId) => {
        ticketClaims.push({ ticketId, userId });
        return null;
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/tickets/abc12345/claim`, {
      method: "POST",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(response.status, 403);
    const payload = await response.json();
    assert.equal(payload.message, "We could not verify that this ticket belongs to you.");
    assert.equal(ticketClaims.length, 0);
  } finally {
    await stopServer(server);
  }
});

test("customer cannot claim a ticket already linked to another account", async () => {
  const ticketClaims = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => [],
      findTicketByLookupCode: async (lookupCode) => ({
        _id: "ticket-1",
        lookupCode,
        ticketNumber: "DMO-001",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567",
        userId: "other-user"
      }),
      claimTicketForUser: async (ticketId, userId) => {
        ticketClaims.push({ ticketId, userId });
        return null;
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/tickets/abc12345/claim`, {
      method: "POST",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(response.status, 403);
    assert.equal(ticketClaims.length, 0);
  } finally {
    await stopServer(server);
  }
});

test("customer claim fails when another account wins the ownership race", async () => {
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => [],
      findTicketByLookupCode: async (lookupCode) => ({
        _id: "ticket-1",
        lookupCode,
        ticketNumber: "DMO-001",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567",
        userId: null
      }),
      claimTicketForUser: async () => null
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/tickets/abc12345/claim`, {
      method: "POST",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(response.status, 409);
  } finally {
    await stopServer(server);
  }
});

test("account push subscription route creates and updates tenant-scoped subscriptions", async () => {
  const permissionChecks = [];
  const saves = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock({
      assertTenantPermission: (user, tenantId, permission) => {
        permissionChecks.push({ userId: user._id, tenantId, permission });
      }
    }),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/tenants": {
      findTenantBySlug: async (slug, options) => {
        assert.deepEqual(options, { activeOnly: true });
        return { _id: "tenant-1", slug };
      }
    },
    "../services/pushNotificationService": {
      saveSubscription: async (input) => {
        saves.push(input);
        return {
          _id: "subscription-1",
          userId: input.user._id,
          tenantId: input.tenant._id,
          endpoint: input.payload.endpoint,
          p256dh: input.payload.keys.p256dh,
          auth: input.payload.keys.auth,
          userAgent: input.userAgent,
          isActive: true
        };
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const createResponse = await fetch(`${baseUrl}/push-subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token",
        "User-Agent": "node-test-agent"
      },
      body: JSON.stringify({
        tenantSlug: "demo-vendor",
        subscription: {
          endpoint: "https://push.example.test/subscription-1",
          keys: {
            p256dh: "p256dh-key-1",
            auth: "auth-key-1"
          }
        }
      })
    });
    assert.equal(createResponse.status, 201);
    const created = await createResponse.json();
    assert.equal(created.subscription.endpoint, "https://push.example.test/subscription-1");
    assert.equal(created.subscription.p256dh, "p256dh-key-1");

    const updateResponse = await fetch(`${baseUrl}/push-subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token",
        "User-Agent": "node-test-agent"
      },
      body: JSON.stringify({
        tenantSlug: "demo-vendor",
        subscription: {
          endpoint: "https://push.example.test/subscription-1",
          keys: {
            p256dh: "p256dh-key-2",
            auth: "auth-key-2"
          }
        }
      })
    });
    assert.equal(updateResponse.status, 201);
    const updated = await updateResponse.json();
    assert.equal(updated.subscription.p256dh, "p256dh-key-2");
    assert.equal(updated.subscription.auth, "auth-key-2");

    assert.deepEqual(permissionChecks, [
      { userId: "user-1", tenantId: "tenant-1", permission: "tenant.queue.read" },
      { userId: "user-1", tenantId: "tenant-1", permission: "tenant.queue.read" }
    ]);
    assert.equal(saves.length, 2);
    assert.equal(saves[0].user._id, "user-1");
    assert.equal(saves[0].tenant._id, "tenant-1");
    assert.equal(saves[0].payload.keys.auth, "auth-key-1");
    assert.equal(saves[1].payload.keys.auth, "auth-key-2");
  } finally {
    await stopServer(server);
  }
});

test("account push subscription route rejects invalid payloads and unauthorized tenant scope", async () => {
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock({
      assertTenantPermission: () => {
        const error = new Error("Forbidden.");
        error.statusCode = 403;
        throw error;
      }
    }),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/tenants": {
      findTenantBySlug: async () => ({ _id: "tenant-2", slug: "other-vendor" })
    },
    "../services/pushNotificationService": {
      saveSubscription: async ({ payload }) => {
        if (!payload?.endpoint || !payload?.keys?.p256dh || !payload?.keys?.auth) {
          const error = new Error("A valid browser push subscription is required.");
          error.statusCode = 400;
          throw error;
        }

        return { _id: "subscription-1" };
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const invalidResponse = await fetch(`${baseUrl}/push-subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer token" },
      body: JSON.stringify({
        subscription: {
          endpoint: "https://push.example.test/missing-keys"
        }
      })
    });
    assert.equal(invalidResponse.status, 400);
    const invalidBody = await invalidResponse.json();
    assert.match(invalidBody.message, /valid browser push subscription/);

    const forbiddenResponse = await fetch(`${baseUrl}/push-subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer token" },
      body: JSON.stringify({
        tenantSlug: "other-vendor",
        subscription: {
          endpoint: "https://push.example.test/subscription-2",
          keys: {
            p256dh: "p256dh-key",
            auth: "auth-key"
          }
        }
      })
    });
    assert.equal(forbiddenResponse.status, 403);
  } finally {
    await stopServer(server);
  }
});

test("account push subscription route deactivates only the authenticated user's subscription", async () => {
  const deletions = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../services/pushNotificationService": {
      deleteSubscription: async (input) => {
        deletions.push(input);
        if (input.subscriptionId === "missing") {
          return null;
        }

        return {
          _id: input.subscriptionId,
          userId: input.user._id,
          isActive: false
        };
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const deleteResponse = await fetch(`${baseUrl}/push-subscriptions/subscription-1`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(deleteResponse.status, 200);
    const body = await deleteResponse.json();
    assert.equal(body.subscription._id, "subscription-1");
    assert.equal(body.subscription.userId, "user-1");
    assert.equal(body.subscription.isActive, false);

    const missingResponse = await fetch(`${baseUrl}/push-subscriptions/missing`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(missingResponse.status, 404);

    assert.equal(deletions.length, 2);
    assert.equal(deletions[0].user._id, "user-1");
    assert.equal(deletions[0].subscriptionId, "subscription-1");
    assert.equal(deletions[1].user._id, "user-1");
    assert.equal(deletions[1].subscriptionId, "missing");
  } finally {
    await stopServer(server);
  }
});

test("customer booking payment proof endpoints delegate through authenticated booking service", async () => {
  const calls = [];
  const booking = {
    _id: "booking-1",
    reference: "BKG-PROOF",
    tenantId: "tenant-1",
    tenantName: "Demo Tenant",
    tenantSlug: "demo",
    locationId: "location-1",
    locationName: "Main Branch",
    locationSlug: "main",
    serviceId: "service-1",
    serviceName: "Consultation",
    serviceSlug: "consultation",
    serviceManualPaymentRequired: false,
    servicePriceAmountCents: 50000,
    serviceCurrency: "PHP",
    servicePriceDisplay: "PHP 500",
    locationPaymentMethodLabel: "GCash InstaPay QR",
    locationPaymentAccountDisplayName: "Demo Tenant Main Branch",
    locationPaymentAccountIdentifierDisplay: "0917 *** 4567",
    locationPaymentQrImageUrl: "https://cdn.example.test/payment-qr.png",
    locationPaymentQrActive: true,
    bookingQuantity: 1,
    customerUserId: "user-1",
    customerName: "Customer One",
    customerEmail: "customer@example.com",
    customerPhone: "09171234567",
    scheduledStartAt: "2026-06-29T02:00:00.000Z",
    scheduledEndAt: "2026-06-29T03:00:00.000Z",
    status: "pending",
    notes: "",
    paymentReference: "REF-123",
    paymentStatus: "pending",
    paymentProofObjectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg",
    paymentProofFileName: "proof.jpg",
    paymentProofContentType: "image/jpeg",
    paymentProofSizeBytes: 1234,
    paymentProofUploadedAt: "2026-06-23T06:00:00.000Z",
    notifyByEmail: true,
    notifyBySms: false,
    smsAlertFeePaymentId: "",
    contactVerifiedAt: "2026-06-23T05:30:00.000Z",
    contactVerificationChannel: "email",
    queueTicketId: null,
    checkedInAt: null,
    noShowAt: null,
    createdAt: "2026-06-23T05:00:00.000Z",
    updatedAt: "2026-06-23T06:00:00.000Z"
  };
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      listBookingsForCustomer: async () => [],
      findBookingById: async () => booking
    },
    "../services/bookingService": {
      createCustomerPaymentProofUpload: async (input) => {
        calls.push(["upload", input]);
        return {
          proof: {
            objectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/proof.jpg",
            fileName: "proof.jpg",
            contentType: "image/jpeg",
            sizeBytes: 1234
          },
          upload: {
            method: "PUT",
            url: "https://example.test/upload",
            headers: { "Content-Type": "image/jpeg" },
            expiresInSeconds: 300
          }
        };
      },
      uploadCustomerPaymentProofDirect: async (input) => {
        calls.push(["direct-upload", input]);
        return {
          proof: {
            objectKey: "payment-proofs/tenants/tenant-1/bookings/booking-1/direct-proof.jpg",
            fileName: "direct-proof.jpg",
            contentType: "image/jpeg",
            sizeBytes: input.fileBuffer.length
          }
        };
      },
      submitCustomerPaymentProof: async (input) => {
        calls.push(["submit", input]);
        return booking;
      },
      createCustomerPaymentProofAccess: async (input) => {
        calls.push(["access", input]);
        return {
          proof: {
            fileName: "proof.jpg",
            contentType: "image/jpeg",
            sizeBytes: 1234,
            uploadedAt: "2026-06-23T06:00:00.000Z"
          },
          access: {
            method: "GET",
            url: "https://example.test/view",
            expiresInSeconds: 300
          }
        };
      }
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const uploadResponse = await fetch(`${baseUrl}/bookings/booking-1/payment-proof/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer token" },
      body: JSON.stringify({
        fileName: "proof.jpg",
        contentType: "image/jpeg",
        sizeBytes: 1234
      })
    });
    assert.equal(uploadResponse.status, 201);
    const upload = await uploadResponse.json();
    assert.equal(upload.upload.method, "PUT");
    assert.equal(upload.proof.objectKey.includes("/bookings/booking-1/"), true);

    const directUploadResponse = await fetch(`${baseUrl}/bookings/booking-1/payment-proof/uploads/direct?fileName=direct-proof.jpg`, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg", Authorization: "Bearer token" },
      body: Buffer.from("proof")
    });
    assert.equal(directUploadResponse.status, 201);
    const directUpload = await directUploadResponse.json();
    assert.equal(directUpload.proof.fileName, "direct-proof.jpg");
    assert.equal(directUpload.proof.sizeBytes, 5);

    const submitResponse = await fetch(`${baseUrl}/bookings/booking-1/payment-proof`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer token" },
      body: JSON.stringify({
        paymentReference: "REF-123",
        objectKey: upload.proof.objectKey,
        fileName: "proof.jpg",
        contentType: "image/jpeg",
        sizeBytes: 1234
      })
    });
    assert.equal(submitResponse.status, 200);
    const submitted = await submitResponse.json();
    assert.equal(submitted.booking.paymentStatus, "pending");
    assert.equal(submitted.booking.paymentProof.fileName, "proof.jpg");
    assert.equal(submitted.booking.manualPaymentDestination, null);

    const accessResponse = await fetch(`${baseUrl}/bookings/booking-1/payment-proof`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(accessResponse.status, 200);
    const access = await accessResponse.json();
    assert.equal(access.access.method, "GET");
    assert.equal(access.proof.contentType, "image/jpeg");

    assert.deepEqual(calls.map(([name]) => name), ["upload", "direct-upload", "submit", "access"]);
    assert.equal(calls.every(([, input]) => input.user._id === "user-1"), true);
  } finally {
    await stopServer(server);
  }
});

test("customer booking detail exposes submitted contacts only to its owner", async () => {
  const booking = {
    _id: "booking-1",
    reference: "BKG-PAY",
    tenantId: "tenant-1",
    tenantName: "Demo Tenant",
    tenantSlug: "demo",
    locationId: "location-1",
    locationName: "Main Branch",
    locationSlug: "main",
    serviceId: "service-1",
    serviceName: "Consultation",
    serviceSlug: "consultation",
    serviceManualPaymentRequired: true,
    servicePriceAmountCents: 50000,
    serviceCurrency: "PHP",
    servicePriceDisplay: "PHP 500",
    locationPaymentMethodLabel: "GCash InstaPay QR",
    locationPaymentAccountDisplayName: "Demo Tenant Main Branch",
    locationPaymentAccountIdentifierDisplay: "0917 *** 4567",
    locationPaymentQrImageUrl: "https://cdn.example.test/payment-qr.png",
    locationPaymentQrActive: true,
    bookingQuantity: 2,
    customerUserId: "user-1",
    customerName: "Customer One",
    customerEmail: "customer@example.com",
    customerPhone: "09171234567",
    scheduledStartAt: "2026-06-29T02:00:00.000Z",
    scheduledEndAt: "2026-06-29T04:00:00.000Z",
    status: "pending",
    notes: "",
    paymentReference: "",
    paymentStatus: "unpaid",
    paymentProofObjectKey: "",
    paymentVerifiedAt: null,
    paymentRejectedAt: null,
    paymentRejectionReason: "",
    notifyByEmail: true,
    notifyBySms: false,
    smsAlertFeePaymentId: "",
    contactVerifiedAt: "2026-06-23T05:30:00.000Z",
    contactVerificationChannel: "email",
    queueTicketId: null,
    checkedInAt: null,
    noShowAt: null,
    createdAt: "2026-06-23T05:00:00.000Z",
    updatedAt: "2026-06-23T05:00:00.000Z"
  };
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": { ...buildAuthMock(), authenticate(req, res, next) {
      if (!req.headers.authorization) return res.status(401).json({ message: "Authentication required." });
      req.user = { _id: req.headers.authorization === 'Bearer foreign' ? 'user-2' : 'user-1' }; next();
    } },
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      findBookingById: async () => booking,
      listBookingsForCustomer: async () => ({ bookings: [booking], totalItems: 1 })
    },
    "../services/bookingService": {
      expirePendingBookingsForCustomer: async () => []
    },
    "../services/ratingService": { getBookingRating: async () => ({ eligible: true, rating: null }) },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/bookings/booking-1`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.ratingStatus, { eligible: true, rating: null });
    assert.equal(body.booking.manualPaymentDestination.methodLabel, "GCash InstaPay QR");
    assert.equal(body.booking.manualPaymentDestination.qrImageUrl, "https://cdn.example.test/payment-qr.png");
    assert.equal(body.booking.manualPaymentDestination.amountCents, 100000);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(body.booking.customerName, 'Customer One');
    assert.equal(body.booking.customerEmail, 'customer@example.com');
    assert.equal(body.booking.customerPhone, '09171234567');
    // Registered customer selected in a Vendor manual booking.
    booking.paymentStatus = "pending";
    booking.contactVerifiedAt = null;
    booking.contactVerificationChannel = null;
    booking.pendingExpiresAt = new Date(Date.now() + 900_000).toISOString();
    const getPaymentDestination = async () => {
      const res = await fetch(`${baseUrl}/bookings/booking-1`, { headers: { Authorization: "Bearer token" } });
      assert.equal(res.status, 200);
      return (await res.json()).booking.manualPaymentDestination;
    };
    assert.deepEqual(await getPaymentDestination(), body.booking.manualPaymentDestination);
    for (const [field, value] of [
      ["paymentStatus", "paid"],
      ["paymentVerifiedAt", booking.createdAt],
      ["paymentRejectedAt", booking.createdAt],
      ["expiredAt", booking.createdAt],
      ["pendingExpiresAt", new Date(Date.now() - 1_000).toISOString()],
      ["status", "canceled"],
      ["status", "completed"],
      ["status", "confirmed"],
      ["checkedInAt", booking.createdAt],
      ["queueTicketId", "ticket-1"],
      ["bookingPaymentSource", "group_funded"],
      ["locationPaymentQrActive", false]
    ]) {
      const previous = booking[field];
      booking[field] = value;
      assert.equal(await getPaymentDestination(), null, field);
      booking[field] = previous;
    }
    booking.paymentProofObjectKey = 'private-proof-object-key';
    const withProof = await fetch(`${baseUrl}/bookings/booking-1`, { headers: { Authorization: 'Bearer token' } });
    assert.equal(withProof.status, 200);
    const proofBody = await withProof.json();
    assert.equal(proofBody.booking.manualPaymentDestination, null);
    assert.doesNotMatch(JSON.stringify(proofBody), /private-proof-object-key|paymentProofObjectKey/);
    const foreign = await fetch(`${baseUrl}/bookings/booking-1`, { headers: { Authorization: 'Bearer foreign' } });
    assert.equal(foreign.status, 404);
    assert.doesNotMatch(await foreign.text(), /Customer One|customer@example.com|09171234567|private-proof-object-key/);
    const anonymous = await fetch(`${baseUrl}/bookings/booking-1`);
    assert.equal(anonymous.status, 401);
    assert.doesNotMatch(await anonymous.text(), /Customer One|customer@example.com|09171234567|private-proof-object-key/);
    const list = await fetch(`${baseUrl}/bookings`, { headers: { Authorization: 'Bearer token' } });
    assert.equal(list.status, 200);
    const listBooking = (await list.json()).bookings[0];
    assert.equal(Object.hasOwn(listBooking, 'customerName'), false);
    assert.equal(Object.hasOwn(listBooking, 'customerEmail'), false);
    assert.equal(Object.hasOwn(listBooking, 'customerPhone'), false);
  } finally {
    await stopServer(server);
  }
});

test("customer booking detail hides manual payment destination when service does not require proof", async () => {
  const booking = {
    _id: "booking-2",
    reference: "BKG-NOPAY",
    tenantId: "tenant-1",
    tenantName: "Demo Tenant",
    tenantSlug: "demo",
    locationId: "location-1",
    locationName: "Main Branch",
    locationSlug: "main",
    serviceId: "service-1",
    serviceName: "Haircut",
    serviceSlug: "haircut",
    serviceManualPaymentRequired: false,
    servicePriceAmountCents: 30000,
    serviceCurrency: "PHP",
    servicePriceDisplay: "PHP 300",
    locationPaymentMethodLabel: "GCash InstaPay QR",
    locationPaymentAccountDisplayName: "Demo Tenant Main Branch",
    locationPaymentAccountIdentifierDisplay: "0917 *** 4567",
    locationPaymentQrImageUrl: "https://cdn.example.test/payment-qr.png",
    locationPaymentQrActive: true,
    bookingQuantity: 1,
    customerUserId: "user-1",
    customerName: "Customer One",
    customerEmail: "customer@example.com",
    customerPhone: "09171234567",
    scheduledStartAt: "2026-06-29T02:00:00.000Z",
    scheduledEndAt: "2026-06-29T04:00:00.000Z",
    status: "pending",
    notes: "",
    paymentReference: "",
    paymentStatus: "unpaid",
    paymentProofObjectKey: "",
    paymentVerifiedAt: null,
    paymentRejectedAt: null,
    paymentRejectionReason: "",
    notifyByEmail: true,
    notifyBySms: false,
    smsAlertFeePaymentId: "",
    contactVerifiedAt: "2026-06-23T05:30:00.000Z",
    contactVerificationChannel: "email",
    queueTicketId: null,
    checkedInAt: null,
    noShowAt: null,
    createdAt: "2026-06-23T05:00:00.000Z",
    updatedAt: "2026-06-23T05:00:00.000Z"
  };
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      findBookingById: async () => booking
    },
    "../services/bookingService": {
      expirePendingBookingsForCustomer: async () => []
    },
    "../services/ratingService": { getBookingRating: async () => ({ eligible: true, rating: null }) },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(`${baseUrl}/bookings/booking-2`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.booking.manualPaymentDestination, null);
    assert.deepEqual(body.ratingStatus, { eligible: true, rating: null });
  } finally {
    await stopServer(server);
  }
});

test("V4 resource booking detail uses the persisted fixed service-line amount", async () => {
  const booking = {
    _id: "booking-resource-1",
    reference: "BKG-RESOURCE",
    tenantId: "tenant-1",
    tenantName: "Demo Tenant",
    tenantSlug: "demo",
    locationId: "location-1",
    locationName: "Main Branch",
    locationSlug: "main",
    serviceId: "service-1",
    serviceName: "Pickleball Court Rental",
    serviceSlug: "pickleball-court-1",
    selectionContractVersion: 4,
    serviceManualPaymentRequired: true,
    servicePriceAmountCents: 45000,
    serviceCurrency: "PHP",
    servicePriceDisplay: "₱450",
    locationPaymentMethodLabel: "GCash InstaPay QR",
    locationPaymentAccountDisplayName: "Demo Tenant Main Branch",
    locationPaymentAccountIdentifierDisplay: "0917 *** 4567",
    locationPaymentQrImageUrl: "https://cdn.example.test/payment-qr.png",
    locationPaymentQrActive: true,
    bookingQuantity: 1,
    bundleItems: [{
      serviceId: "service-1",
      serviceName: "Pickleball Court Rental",
      serviceSlug: "pickleball-court-1",
      bookingQuantity: 1,
      priceAmountCents: 45000,
      currency: "PHP",
      sortOrder: 0
    }],
    resourceSelection: { services: [{ durationCount: 3, resources: [{ resourceMemberName: "Court 1" }, { resourceMemberName: "Court 2" }] }] },
    customerUserId: "user-1",
    paymentStatus: "unpaid",
    paymentProofObjectKey: "",
    paymentVerifiedAt: null,
    paymentRejectedAt: null,
    status: "pending"
  };
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": { listTicketsForCustomerAccount: async () => [] },
    "../repositories/bookings": { findBookingById: async () => booking },
    "../config/db": { pool: {} },
    "../services/bookingService": { expirePendingBookingsForCustomer: async () => [] },
    "../services/bookingSelectionServiceV4": { publicDetails: async () => booking.resourceSelection },
    "../services/ratingService": { getBookingRating: async () => ({ eligible: true, rating: null }) },
    "../services/passwordResetService": { changePassword: async () => {} }
  });
  const { server, baseUrl } = await startServer(router, "/api/account");
  try {
    let response = await fetch(`${baseUrl}/bookings/${booking._id}`, { headers: { Authorization: "Bearer token" } });
    assert.equal(response.status, 200);
    const initialBody = await response.json();
    assert.deepEqual(initialBody.ratingStatus, { eligible: true, rating: null });
    let destination = initialBody.booking.manualPaymentDestination;
    assert.equal(destination.amountCents, 45000);
    assert.equal(destination.amountPendingConfirmation, false);

    booking.resourceSelection.services[0].durationCount = 1;
    booking.paymentStatus = "pending";
    response = await fetch(`${baseUrl}/bookings/${booking._id}`, { headers: { Authorization: "Bearer token" } });
    destination = (await response.json()).booking.manualPaymentDestination;
    assert.equal(destination.amountCents, 45000);

    booking.bundleItems[0].priceAmountCents = null;
    response = await fetch(`${baseUrl}/bookings/${booking._id}`, { headers: { Authorization: "Bearer token" } });
    destination = (await response.json()).booking.manualPaymentDestination;
    assert.equal(destination.amountCents, null);
    assert.equal(destination.amountPendingConfirmation, true);
  } finally {
    await stopServer(server);
  }
});

async function scopedBookingFixture(options, work) {
  const client = { query: async (sql) => ({ rows: sql.includes('FROM platform_maintenance') ? [require('./helpers/maintenanceFixture.cjs').row] : sql.includes("FROM users") ? [{ id: options.actorUserId }] : [] }) };
  assert.equal(await options.authorize(client, options), true);
  return work(client, {});
}

test("customer bookings can be created only inside vendor availability", async () => {
  const bookings = [];
  const initialScheduledStartAt = buildFutureManilaSlot(1, 1, 10, 0);
  const rejectedScheduledStartAt = buildFutureManilaSlot(1, 1, 18, 0);
  let verifiedScheduledStartAt = initialScheduledStartAt;
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      listBookingsForCustomer: async () => bookings,
      createBooking: async (data) => {
        const booking = {
          _id: "booking-1",
          reference: "BKG-TEST0001",
          tenantId: "tenant-1",
          tenantName: "Demo Tenant",
          tenantSlug: "demo",
          locationId: "location-1",
          locationName: "Main Branch",
          locationSlug: "main",
          serviceId: "service-1",
          serviceName: "Consultation",
          serviceSlug: "consultation",
          servicePriceDisplay: "PHP 500",
          customerUserId: data.customerUserId,
          customerName: data.customerName,
          customerEmail: data.customerEmail,
          customerPhone: data.customerPhone,
          scheduledStartAt: data.scheduledStartAt,
          scheduledEndAt: data.scheduledEndAt,
          status: "pending",
          notes: data.notes || "",
          paymentReference: data.paymentReference || "",
          paymentStatus: "unpaid",
          createdAt: "2026-06-22T00:00:00.000Z",
          updatedAt: "2026-06-22T00:00:00.000Z"
        };
        bookings.push(booking);
        return booking;
      }
    },
    "../services/bookingService": requireWithMocks("../src/services/bookingService.js", {
      "../repositories/resourceLedger": { withScopeTransaction: scopedBookingFixture },
      "../config/db": {
        withTransaction: async (work) => work(null)
      },
      "../repositories/bookings": {
        countOverlappingActiveBookings: async () => 0,
        createBooking: async (data) => {
          const booking = {
            _id: "booking-1",
            reference: "BKG-TEST0001",
            tenantId: "tenant-1",
            tenantName: "Demo Tenant",
            tenantSlug: "demo",
            locationId: "location-1",
            locationName: "Main Branch",
            locationSlug: "main",
            serviceId: "service-1",
            serviceName: "Consultation",
            serviceSlug: "consultation",
            servicePriceDisplay: "PHP 500",
            customerUserId: data.customerUserId,
            customerName: data.customerName,
            customerEmail: data.customerEmail,
            customerPhone: data.customerPhone,
            scheduledStartAt: data.scheduledStartAt,
            scheduledEndAt: data.scheduledEndAt,
            status: "pending",
            notes: data.notes || "",
            paymentReference: data.paymentReference || "",
            paymentStatus: "unpaid",
            createdAt: "2026-06-22T00:00:00.000Z",
            updatedAt: "2026-06-22T00:00:00.000Z"
          };
          bookings.push(booking);
          return booking;
        }
      },
      "../repositories/tenants": {
        findTenantBySlug: async (slug) =>
          slug === "demo"
            ? {
                _id: "tenant-1",
                slug: "demo",
                name: "Demo Tenant",
                publicProfileEnabled: true,
                vendorApprovalStatus: "approved"
              }
            : null
      },
      "../repositories/storeLocations": {
        findLocationByTenantAndSlug: async (_tenantId, slug) =>
          slug === "main"
            ? {
                _id: "location-1",
                tenantId: "tenant-1",
                slug: "main",
                name: "Main Branch",
                isActive: true
              }
            : null
      },
      "../repositories/locationServices": {
        findLocationServiceByLocationAndServiceId: async () => ({
          _id: "location-service-1",
          tenantId: "tenant-1",
          locationId: "location-1",
          serviceId: "service-1",
          capacity: 1,
          isActive: true
        })
      },
      "../repositories/vendorServices": {
        normalizeServiceSlug: (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
        findServiceByTenantAndSlug: async (_tenantId, slug) =>
          slug === "consultation"
            ? {
                _id: "service-1",
                tenantId: "tenant-1",
                name: "Consultation",
                slug: "consultation",
                durationMinutes: 60,
                isActive: true
              }
            : null
      },
      "../repositories/vendorAvailability": {
        listAvailabilityByLocation: async () => ({
          blocks: [
            {
              _id: "block-1",
              tenantId: "tenant-1",
              locationId: "location-1",
              serviceId: "service-1",
              weekday: 1,
              startsAt: "09:00",
              endsAt: "17:00",
              capacity: 1,
              isActive: true
            }
          ],
          exceptions: []
        })
      },
      "./bookingOtpService": {
        getVerifiedBookingPayload: async () => ({
          otpId: "booking-otp-1",
          contactVerifiedAt: "2026-06-29T01:55:00.000Z",
          contactVerificationChannel: "email",
      payload: {
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: verifiedScheduledStartAt,
            customerName: "Customer One",
            customerEmail: "customer@example.com",
            customerPhone: "09171234567",
            notifyBySms: false,
            notes: "First visit"
          }
        }),
        consumeBookingVerificationToken: async () => {}
      },
      "./bookingSmsAlertPaymentService": {
        getBookingSmsFeeForTenant: async () => ({ enabled: false, amountCents: 0, currency: "PHP", displayAmount: "PHP 0.00", planSlug: "economical" }),
        shouldChargeBookingSmsFee: () => false,
        assertPaidBookingSmsPayment: async () => {}
      },
      "./notificationService": {
        sendEmail: async () => {},
        sendSms: async () => {}
      }
    }),
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const acceptedResponse = await fetch(`${baseUrl}/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token"
      },
      body: JSON.stringify({
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: initialScheduledStartAt,
        bookingVerificationToken: "verified-token",
        notes: "First visit"
      })
    });
    assert.equal(acceptedResponse.status, 201);
    const accepted = await acceptedResponse.json();
    assert.equal(accepted.booking.reference, "BKG-TEST0001");
    assert.equal(accepted.booking.status, "pending");

    verifiedScheduledStartAt = rejectedScheduledStartAt;
    const rejectedResponse = await fetch(`${baseUrl}/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token"
      },
      body: JSON.stringify({
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: rejectedScheduledStartAt,
        bookingVerificationToken: "verified-token"
      })
    });
    assert.equal(rejectedResponse.status, 409);

    const listResponse = await fetch(`${baseUrl}/bookings`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(listResponse.status, 200);
    assert.equal((await listResponse.json()).bookings.length, 1);
  } finally {
    await stopServer(server);
  }
});

test("customer bookings route forwards search, status, and date filters", async () => {
  const captured = [];
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      listBookingsForCustomer: async (_userId, options) => {
        captured.push(options);
        return [];
      }
    },
    "../services/bookingService": {
      expirePendingBookingsForCustomer: async () => []
    },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const response = await fetch(
      `${baseUrl}/bookings?search=Haircut&status=confirmed&scheduledDateFrom=2026-07-01&scheduledDateTo=2026-07-31`,
      {
        headers: { Authorization: "Bearer token" }
      }
    );

    assert.equal(response.status, 200);
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0], {
      page: 1,
      pageSize: 10,
      offset: 0,
      search: "Haircut",
      status: "confirmed",
      scheduledDateFrom: "2026-07-01",
      scheduledDateTo: "2026-07-31"
    });
  } finally {
    await stopServer(server);
  }
});

test("customer bookings use store hours when no booking availability is configured", async () => {
  const bookings = [];
  const initialScheduledStartAt = buildFutureManilaSlot(1, 1, 10, 0);
  const rejectedScheduledStartAt = buildFutureManilaSlot(1, 1, 18, 0);
  let verifiedScheduledStartAt = initialScheduledStartAt;
  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      listBookingsForCustomer: async () => bookings,
      createBooking: async (data) => {
        const booking = {
          _id: "booking-1",
          reference: "BKG-TEST0002",
          tenantId: "tenant-1",
          tenantName: "Demo Tenant",
          tenantSlug: "demo",
          locationId: "location-1",
          locationName: "Main Branch",
          locationSlug: "main",
          serviceId: "service-1",
          serviceName: "Consultation",
          serviceSlug: "consultation",
          servicePriceDisplay: "PHP 500",
          customerUserId: data.customerUserId,
          customerName: data.customerName,
          customerEmail: data.customerEmail,
          customerPhone: data.customerPhone,
          scheduledStartAt: data.scheduledStartAt,
          scheduledEndAt: data.scheduledEndAt,
          status: "pending",
          notes: data.notes || "",
          paymentReference: data.paymentReference || "",
          paymentStatus: "unpaid",
          createdAt: "2026-06-22T00:00:00.000Z",
          updatedAt: "2026-06-22T00:00:00.000Z"
        };
        bookings.push(booking);
        return booking;
      }
    },
    "../services/bookingService": requireWithMocks("../src/services/bookingService.js", {
      "../repositories/resourceLedger": { withScopeTransaction: scopedBookingFixture },
      "../config/db": {
        withTransaction: async (work) => work(null)
      },
      "../repositories/bookings": {
        countOverlappingActiveBookings: async () => 0,
        createBooking: async (data) => {
          const booking = {
            _id: "booking-1",
            reference: "BKG-TEST0002",
            tenantId: "tenant-1",
            tenantName: "Demo Tenant",
            tenantSlug: "demo",
            locationId: "location-1",
            locationName: "Main Branch",
            locationSlug: "main",
            serviceId: "service-1",
            serviceName: "Consultation",
            serviceSlug: "consultation",
            servicePriceDisplay: "PHP 500",
            customerUserId: data.customerUserId,
            customerName: data.customerName,
            customerEmail: data.customerEmail,
            customerPhone: data.customerPhone,
            scheduledStartAt: data.scheduledStartAt,
            scheduledEndAt: data.scheduledEndAt,
            status: "pending",
            notes: data.notes || "",
            paymentReference: data.paymentReference || "",
            paymentStatus: "unpaid",
            createdAt: "2026-06-22T00:00:00.000Z",
            updatedAt: "2026-06-22T00:00:00.000Z"
          };
          bookings.push(booking);
          return booking;
        }
      },
      "../repositories/tenants": {
        findTenantBySlug: async () => ({
          _id: "tenant-1",
          slug: "demo",
          name: "Demo Tenant",
          publicProfileEnabled: true,
          vendorApprovalStatus: "approved"
        })
      },
      "../repositories/storeLocations": {
        findLocationByTenantAndSlug: async () => ({
          _id: "location-1",
          tenantId: "tenant-1",
          slug: "main",
          name: "Main Branch",
          timezone: "Asia/Manila",
          isActive: true
        }),
        listHoursByLocationId: async () => [
          { weekday: 1, opensAt: "09:00", closesAt: "17:00", isClosed: false }
        ]
      },
      "../repositories/locationServices": {
        findLocationServiceByLocationAndServiceId: async () => ({
          _id: "location-service-1",
          tenantId: "tenant-1",
          locationId: "location-1",
          serviceId: "service-1",
          capacity: 1,
          isActive: true
        })
      },
      "../repositories/vendorServices": {
        normalizeServiceSlug: (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
        findServiceByTenantAndSlug: async () => ({
          _id: "service-1",
          tenantId: "tenant-1",
          name: "Consultation",
          slug: "consultation",
          durationMinutes: 60,
          isActive: true
        })
      },
      "../repositories/vendorAvailability": {
        listAvailabilityByLocation: async () => ({
          blocks: [],
          exceptions: []
        })
      },
      "./bookingOtpService": {
        getVerifiedBookingPayload: async () => ({
          otpId: "booking-otp-1",
          contactVerifiedAt: "2026-06-29T01:55:00.000Z",
          contactVerificationChannel: "email",
          payload: {
            tenantSlug: "demo",
            locationSlug: "main",
            serviceSlug: "consultation",
            scheduledStartAt: verifiedScheduledStartAt,
            customerName: "Customer One",
            customerEmail: "customer@example.com",
            customerPhone: "09171234567",
            notifyBySms: false,
            notes: ""
          }
        }),
        consumeBookingVerificationToken: async () => {}
      },
      "./bookingSmsAlertPaymentService": {
        getBookingSmsFeeForTenant: async () => ({ enabled: false, amountCents: 0, currency: "PHP", displayAmount: "PHP 0.00", planSlug: "economical" }),
        shouldChargeBookingSmsFee: () => false,
        assertPaidBookingSmsPayment: async () => {}
      },
      "./notificationService": {
        sendEmail: async () => {},
        sendSms: async () => {}
      }
    }),
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const acceptedResponse = await fetch(`${baseUrl}/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token"
      },
      body: JSON.stringify({
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: initialScheduledStartAt,
        bookingVerificationToken: "verified-token"
      })
    });
    assert.equal(acceptedResponse.status, 201);
    assert.equal((await acceptedResponse.json()).booking.reference, "BKG-TEST0002");

    verifiedScheduledStartAt = rejectedScheduledStartAt;
    const rejectedResponse = await fetch(`${baseUrl}/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token"
      },
      body: JSON.stringify({
        tenantSlug: "demo",
        locationSlug: "main",
        serviceSlug: "consultation",
        scheduledStartAt: rejectedScheduledStartAt,
        bookingVerificationToken: "verified-token"
      })
    });
    assert.equal(rejectedResponse.status, 409);
  } finally {
    await stopServer(server);
  }
});

test("customer can view and cancel own pending booking before check-in", async () => {
  const bookings = new Map([
    [
      "booking-1",
      {
        _id: "booking-1",
        reference: "BKG-TEST0003",
        tenantId: "tenant-1",
        tenantName: "Demo Tenant",
        tenantSlug: "demo",
        locationId: "location-1",
        locationName: "Main Branch",
        locationSlug: "main",
        serviceId: "service-1",
        serviceName: "Consultation",
        serviceSlug: "consultation",
        servicePriceDisplay: "PHP 500",
        customerUserId: "user-1",
        customerName: "Customer One",
        customerEmail: "customer@example.com",
        customerPhone: "09171234567",
        scheduledStartAt: "2026-07-06T01:00:00.000Z",
        scheduledEndAt: "2026-07-06T02:00:00.000Z",
        status: "pending",
        notes: "",
        paymentReference: "",
        paymentStatus: "unpaid",
        notifyByEmail: true,
        notifyBySms: false,
        smsAlertFeePaymentId: "",
        contactVerifiedAt: "2026-07-06T00:30:00.000Z",
        contactVerificationChannel: "email",
        queueTicketId: null,
        checkedInAt: null,
        noShowAt: null,
        createdAt: "2026-07-06T00:30:00.000Z",
        updatedAt: "2026-07-06T00:30:00.000Z"
      }
    ]
  ]);

  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      listBookingsForCustomer: async () => [...bookings.values()],
      findBookingById: async (bookingId) => bookings.get(String(bookingId)) || null,
        findBookingByIdForUpdate: async (bookingId) => bookings.get(String(bookingId)) || null,
      updateBooking: async (bookingId, data) => {
        const current = bookings.get(String(bookingId));
        const updated = { ...current, ...data, updatedAt: "2026-07-06T00:40:00.000Z" };
        bookings.set(String(bookingId), updated);
        return updated;
      }
    },
    "../services/bookingService": requireWithMocks("../src/services/bookingService.js", {
      "../repositories/resourceLedger": { withScopeTransaction: scopedBookingFixture },
      "../repositories/bookings": {
        findBookingById: async (bookingId) => bookings.get(String(bookingId)) || null,
        findBookingByIdForUpdate: async (bookingId) => bookings.get(String(bookingId)) || null,
        updateBooking: async (bookingId, data) => {
          const current = bookings.get(String(bookingId));
          const updated = { ...current, ...data, updatedAt: "2026-07-06T00:40:00.000Z" };
          bookings.set(String(bookingId), updated);
          return updated;
        }
      },
      "../repositories/tenants": {},
      "../repositories/storeLocations": {},
      "../repositories/vendorServices": {
        normalizeServiceSlug: (value) => String(value || "").trim().toLowerCase()
      },
      "../repositories/vendorAvailability": {},
      "./bookingOtpService": {},
      "./bookingSmsAlertPaymentService": {},
      "./notificationService": {
        sendEmail: async () => {},
        sendSms: async () => {}
      }
    }),
    "../services/ratingService": { getBookingRating: async () => ({ eligible: true, rating: null }) },
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const detailResponse = await fetch(`${baseUrl}/bookings/booking-1`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(detailResponse.status, 200);
    const detailBody = await detailResponse.json();
    assert.equal(detailBody.booking.reference, "BKG-TEST0003");
    assert.deepEqual(detailBody.ratingStatus, { eligible: true, rating: null });

    const cancelResponse = await fetch(`${baseUrl}/bookings/booking-1`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token"
      },
      body: JSON.stringify({ reason: "Schedule changed" })
    });
    assert.equal(cancelResponse.status, 200);
    const cancelled = await cancelResponse.json();
    assert.equal(cancelled.booking.status, "canceled");
    assert.equal(cancelled.booking.notes, "Schedule changed");
  } finally {
    await stopServer(server);
  }
});

test("customer booking cancellation rejects other owners and checked-in bookings", async () => {
  const bookings = new Map([
    [
      "other-booking",
      {
        _id: "other-booking",
        tenantId: "tenant-1",
        customerUserId: "other-user",
        status: "pending",
        checkedInAt: null,
        queueTicketId: null
      }
    ],
    [
      "checked-in-booking",
      {
        _id: "checked-in-booking",
        tenantId: "tenant-1",
        customerUserId: "user-1",
        status: "confirmed",
        checkedInAt: "2026-07-06T01:05:00.000Z",
        queueTicketId: "ticket-1"
      }
    ],
    [
      "completed-booking",
      {
        _id: "completed-booking",
        tenantId: "tenant-1",
        customerUserId: "user-1",
        status: "completed",
        checkedInAt: null,
        queueTicketId: null
      }
    ]
  ]);

  const router = requireWithMocks("../src/routes/accountRoutes.js", {
    "../middleware/auth": buildAuthMock(),
    "../middleware/asyncHandler": buildAsyncHandlerMock(),
    "../repositories/tickets": {
      listTicketsForCustomerAccount: async () => []
    },
    "../repositories/bookings": {
      listBookingsForCustomer: async () => [],
      findBookingById: async (bookingId) => bookings.get(String(bookingId)) || null
    },
    "../services/bookingService": requireWithMocks("../src/services/bookingService.js", {
      "../repositories/bookings": {
        findBookingById: async (bookingId) => bookings.get(String(bookingId)) || null,
        updateBooking: async () => {
          throw new Error("updateBooking should not be called");
        }
      },
      "../repositories/tenants": {},
      "../repositories/storeLocations": {},
      "../repositories/vendorServices": {
        normalizeServiceSlug: (value) => String(value || "").trim().toLowerCase()
      },
      "../repositories/vendorAvailability": {},
      "./bookingOtpService": {},
      "./bookingSmsAlertPaymentService": {},
      "./notificationService": {
        sendEmail: async () => {},
        sendSms: async () => {}
      }
    }),
    "../services/passwordResetService": {
      changePassword: async () => {}
    }
  });

  const { server, baseUrl } = await startServer(router, "/api/account");

  try {
    const otherResponse = await fetch(`${baseUrl}/bookings/other-booking`, {
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(otherResponse.status, 404);

    const checkedInResponse = await fetch(`${baseUrl}/bookings/checked-in-booking`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(checkedInResponse.status, 409);

    const terminalResponse = await fetch(`${baseUrl}/bookings/completed-booking`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token" }
    });
    assert.equal(terminalResponse.status, 409);
  } finally {
    await stopServer(server);
  }
});

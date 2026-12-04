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
      // Try the next candidate.
    }
  }

  throw new Error(`Unable to resolve mock path: ${requestPath}`);
}

function requireWithMocks(targetPath, mocks) {
  const resolvedTarget = require.resolve(targetPath);
  const originals = new Map();

  try {
    for (const [requestPath, mockExports] of Object.entries({ "../services/welcomeEmailService": { sendWelcomeEmail: async () => true }, ...mocks })) {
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

function createMockRes() {
  return {
    statusCode: 200,
    jsonBody: null,
    redirectUrl: null,
    cookies: [],
    append(name, value) {
      if (name === "Set-Cookie") this.cookies.push(value);
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.jsonBody = payload;
      return this;
    },
    redirect(url) {
      this.redirectUrl = url;
      return this;
    }
  };
}

function getRouteHandlers(router, method, routePath) {
  const layer = router.stack.find(
    (entry) => entry.route && entry.route.path === routePath && entry.route.stack.length > 0
  );

  if (!layer) {
    throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
  }

  return layer.route.stack.map((stackEntry) => stackEntry.handle);
}

test("oauth start route redirects to the provider authorization URL", () => {
  let capturedProvider = "";
  let capturedState = "";
  let capturedOptions;
  let capturedPayload;
  const authRoutes = requireWithMocks("../src/routes/authRoutes.js", {
    "../config/db": {},
    "../repositories/tenants": {},
    "../repositories/authSessions": {},
    "../repositories/users": {},
    "../middleware/asyncHandler": (handler) => handler,
    "../middleware/auth": {
      authenticate: (_req, _res, next) => next(),
      maybeAuthenticate: (_req, _res, next) => next()
    },
    "../services/authService": {
      normalizeEmail: (value) => String(value || "").trim().toLowerCase(),
      getRequestIp: () => null,
      getUserAgent: () => null,
      recordLoginAttempt: async () => {},
      isUserLocked: () => false,
      verifyPasswordLogin: async () => true,
      handleFailedPasswordLogin: async () => ({}),
      handleSuccessfulPasswordLogin: async () => ({})
    },
    "../services/oauthService": {
      buildAuthorizationUrl: (provider, state, options) => {
        capturedProvider = provider;
        capturedState = state;
        capturedOptions = options;
        return `https://oauth.example/${provider}?state=${encodeURIComponent(state)}`;
      },
      buildClientCallbackUrl: () => "",
      buildProviderAvailability: () => ({ google: true, facebook: false }),
      createOAuthState: (payload) => { capturedPayload = payload; return `state:${payload.provider}:${payload.intent}`; },
      exchangeCodeForProfile: async () => ({}),
      ensureSupportedProvider: () => {},
      getProviderLabel: (provider) => provider,
      readOAuthState: () => ({ provider: "google", intent: "login" })
    },
    "../services/notificationService": {},
    "../services/passwordResetService": {},
    "../services/securityEventService": { logSecurityEvent: async () => {} },
    "../services/sessionService": {}
  });

  const [handler] = getRouteHandlers(authRoutes, "get", "/oauth/:provider/start");
  const req = {
    params: { provider: "google" },
    query: { intent: "register_vendor" }
  };
  const res = createMockRes();

  handler(req, res);

  assert.equal(capturedProvider, "google");
  assert.equal(capturedState, "state:google:register_vendor");
  assert.equal(res.redirectUrl, "https://oauth.example/google?state=state%3Agoogle%3Aregister_vendor");
  const next = "/dashboard/queue?boardPairing=" + "a".repeat(32);
  handler({params: {provider: "google"}, query: {intent: "login", next}}, createMockRes());
  assert.equal(capturedPayload.next, next);
  handler({params: {provider: "facebook"}, query: {intent: "login", next: "https://attacker.example"}}, createMockRes());
  assert.equal(capturedPayload.next, null);

  const appleResponse = createMockRes();
  handler({params: {provider: "apple"}, query: {intent: "login", surface: "customer", next: "/account/dashboard"}}, appleResponse);
  assert.equal(capturedProvider, "apple");
  assert.match(capturedOptions.nonce, /^[A-Za-z0-9_-]{32}$/u);
  assert.equal(capturedPayload.surface, "customer");
  assert.equal(capturedPayload.next, "/account/dashboard");
});

test("provider errors return only verified state to the originating app", async () => {
  const oauthService = require("../src/services/oauthService");
  const jwt = require("jsonwebtoken");
  const env = require("../src/config/env");
  let redirectPayload;
  let exchangeCount = 0;
  const authRoutes = requireWithMocks("../src/routes/authRoutes.js", {
    "../config/db": {},
    "../repositories/tenants": {},
    "../repositories/authSessions": {},
    "../repositories/users": {},
    "../middleware/asyncHandler": (handler) => handler,
    "../middleware/auth": { authenticate: (_req, _res, next) => next(), maybeAuthenticate: (_req, _res, next) => next() },
    "../services/authService": {},
    "../services/oauthService": {
      ...oauthService,
      buildClientCallbackUrl: (payload) => { redirectPayload = payload; return "https://example.test/oauth/callback"; },
      exchangeCodeForProfile: async () => { exchangeCount += 1; throw new Error("unexpected exchange"); }
    },
    "../services/notificationService": {},
    "../services/passwordResetService": {},
    "../services/securityEventService": {},
    "../services/sessionService": {}
  });
  const [handler] = getRouteHandlers(authRoutes, "all", "/oauth/:provider/callback");
  const invoke = async (provider, method, state) => {
    redirectPayload = undefined;
    const fields = { state, error: "access_denied", error_description: "Provider denied access" };
    await handler({ method, params: { provider }, query: method === "GET" ? fields : {}, body: method === "POST" ? fields : {} }, createMockRes());
    return redirectPayload;
  };

  for (const provider of ["google", "facebook", "apple"]) {
    for (const surface of ["customer", "vendor"]) {
      const state = oauthService.createOAuthState({ provider, surface, intent: "login" });
      const result = await invoke(provider, provider === "apple" ? "POST" : "GET", state);
      assert.equal(result.surface, surface);
      assert.equal(result.error, "Provider denied access");
    }
  }

  const validState = oauthService.createOAuthState({ provider: "google", surface: "vendor", intent: "login" });
  const expiredState = jwt.sign({ provider: "google", surface: "vendor", intent: "login" }, env.jwtSecret, { expiresIn: -1 });
  for (const state of [undefined, `${validState}tampered`, expiredState]) {
    const result = await invoke("google", "GET", state);
    assert.equal(result.surface, undefined);
    assert.notEqual(result.error, "Provider denied access");
  }
  const mismatch = await invoke("facebook", "GET", validState);
  assert.equal(mismatch.surface, undefined);
  assert.match(mismatch.error, /provider mismatch/i);
  assert.equal(exchangeCount, 0);
});

test("oauth callback route completes login and redirects with tokens", async () => {
  const sessionResult = {
    accessToken: "access-token",
    refreshToken: "refresh-token",
    session: { _id: "session-1" }
  };
  const welcomeCalls = [];
  let existing = false;
  let intent = "login";
  let next = null;
  let receivedProfile = null;
  let receivedCallbackArgs = null;
  const oauthUser = {
    _id: "user-1",
    name: "Customer Example",
    username: "customer_example",
    email: "customer@example.com",
    phone: null,
    roles: ["customer"],
    emailVerified: true,
    passwordHash: null,
    oauthAccounts: [],
    tenantMemberships: []
  };
  const authRoutes = requireWithMocks("../src/routes/authRoutes.js", {
    "../services/welcomeEmailService": { sendWelcomeEmail: async (payload) => { welcomeCalls.push(payload); } },
    "../config/db": { withTransaction: async (callback) => callback({}) },
    "../repositories/tenants": {
      findTenantsByIds: async () => []
    },
    "../repositories/authSessions": {},
    "../repositories/users": {
      findUserByOauthAccount: async () => existing ? oauthUser : null,
      findUserByEmail: async () => null,
      findUserByUsername: async () => null,
      createUser: async () => oauthUser,
      addOauthAccount: async (_userId, _account) => oauthUser,
      updateUser: async (_userId, _updates) => oauthUser
    },
    "../middleware/asyncHandler": (handler) => handler,
    "../middleware/auth": {
      authenticate: (_req, _res, next) => next(),
      maybeAuthenticate: (_req, _res, next) => next()
    },
    "../services/authService": {
      normalizeEmail: (value) => String(value || "").trim().toLowerCase(),
      getRequestIp: () => "127.0.0.1",
      getUserAgent: () => "test-agent",
      recordLoginAttempt: async () => {},
      isUserLocked: () => false,
      verifyPasswordLogin: async () => true,
      handleFailedPasswordLogin: async () => ({}),
      handleSuccessfulPasswordLogin: async () => ({})
    },
    "../services/oauthService": {
      buildAuthorizationUrl: () => "",
      buildServerCallbackUrl: (provider) => `https://api.example/api/auth/oauth/${provider}/callback`,
      buildClientCallbackUrl: (payload) => {
        receivedCallbackArgs = payload;
        return "https://app.example/oauth/callback";
      },
      buildProviderAvailability: () => ({ google: true, facebook: false }),
      createOAuthState: () => "",
      exchangeCodeForProfile: async (payload) => {
        receivedProfile = payload;
        return {
          provider: "google",
          providerUserId: "provider-user-1",
          email: "customer@example.com",
          emailVerified: true,
          name: "Customer Example"
        };
      },
      ensureSupportedProvider: () => {},
      getProviderLabel: (provider) => provider,
      readOAuthState: () => ({ provider: "google", intent, next })
    },
    "../services/notificationService": {},
    "../services/passwordResetService": {},
    "../services/securityEventService": { logSecurityEvent: async () => {} },
    "../services/sessionService": {
      createAuthSession: async () => sessionResult
    }
  });

  const routeHandlers = getRouteHandlers(authRoutes, "all", "/oauth/:provider/callback");
  const handler = routeHandlers[0];
  const req = {
    method: "GET",
    params: { provider: "google" },
    query: { code: "auth-code", state: "oauth-state" },
    body: {},
    headers: {},
    user: null
  };
  const res = createMockRes();

  await handler(req, res);

  assert.deepEqual(receivedProfile, {
    provider: "google",
    code: "auth-code",
    requestBody: {},
    redirectUri: "https://api.example/api/auth/oauth/google/callback"
  });
  assert.deepEqual(receivedCallbackArgs, { next: "/" });
  assert.equal(res.redirectUrl, "https://app.example/oauth/callback");
  assert.deepEqual(welcomeCalls, [{ user: oauthUser }]);
  existing = true;
  next = "/dashboard/queue?boardPairing=" + "b".repeat(32);
  await handler(req, createMockRes());
  assert.equal(receivedCallbackArgs.next, next);
  next = "//attacker.example";
  await handler(req, createMockRes());
  assert.equal(receivedCallbackArgs.next, "/");
  next = null;
  existing = true;
  await handler(req, createMockRes());
  assert.equal(welcomeCalls.length, 1, "ordinary login does not send another welcome");
  existing = false;
  intent = "register_vendor";
  await handler(req, createMockRes());
  assert.equal(welcomeCalls.length, 1, "vendor OAuth waits for workspace completion");
});

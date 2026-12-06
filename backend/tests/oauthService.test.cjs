const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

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

test("oauth service exposes configured provider availability and callback URLs", () => {
  const oauthService = requireWithMocks("../src/services/oauthService.js", {
    "../config/env": {
      googleClientId: "google-client",
      googleClientSecret: "google-secret",
      facebookAppId: "",
      facebookAppSecret: "",
      serverUrl: "https://api.example.com",
      appBaseUrl: "https://app.example.com",
      oauthCallbackPath: "/oauth/callback",
      oauthStateTtlMinutes: 10,
      jwtSecret: "test-secret",
      appleClientId: "com.getprio.getprioMobile",
      appleWebClientId: "online.getprio.web",
      appleTeamId: "apple-team",
      appleKeyId: "apple-key",
      applePrivateKey: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----"
    }
  });

  assert.deepEqual(oauthService.buildProviderAvailability(), {
    google: true,
    facebook: false,
    apple: true
  });

  const callbackUrl = oauthService.buildClientCallbackUrl({
    token: "access-token",
    refreshToken: "refresh-token",
    next: "/dashboard",
    error: ""
  });

  assert.equal(
    callbackUrl,
    "https://app.example.com/oauth/callback#next=%2Fdashboard"
  );

  const state = oauthService.createOAuthState({
    provider: "google",
    intent: "login",
    surface: "customer"
  });
  const parsedState = oauthService.readOAuthState(state);

  assert.equal(parsedState.provider, "google");
  assert.equal(parsedState.intent, "login");
  assert.equal(parsedState.surface, "customer");
});

test("oauth service builds provider-specific authorization URLs", () => {
  const oauthService = requireWithMocks("../src/services/oauthService.js", {
    "../config/env": {
      googleClientId: "google-client",
      googleClientSecret: "google-secret",
      facebookAppId: "facebook-app",
      facebookAppSecret: "facebook-secret",
      serverUrl: "https://api.example.com",
      appBaseUrl: "https://app.example.com",
      oauthCallbackPath: "/oauth/callback",
      oauthStateTtlMinutes: 10,
      jwtSecret: "test-secret",
      appleClientId: "com.getprio.web",
      appleTeamId: "apple-team",
      appleKeyId: "apple-key",
      applePrivateKey: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----"
    }
  });

  const googleState = oauthService.createOAuthState({
    provider: "google",
    intent: "register_customer"
  });
  const googleUrl = new URL(oauthService.buildAuthorizationUrl("google", googleState));
  assert.equal(googleUrl.origin, "https://accounts.google.com");
  assert.equal(googleUrl.pathname, "/o/oauth2/v2/auth");
  assert.equal(googleUrl.searchParams.get("client_id"), "google-client");
  assert.equal(
    googleUrl.searchParams.get("redirect_uri"),
    "https://api.example.com/api/auth/oauth/google/callback"
  );
  assert.equal(googleUrl.searchParams.get("scope"), "openid email profile");
  assert.equal(googleUrl.searchParams.get("state"), googleState);

  const facebookState = oauthService.createOAuthState({
    provider: "facebook",
    intent: "login"
  });
  const facebookUrl = new URL(oauthService.buildAuthorizationUrl("facebook", facebookState));
  assert.equal(facebookUrl.origin, "https://www.facebook.com");
  assert.equal(facebookUrl.pathname, "/dialog/oauth");
  assert.equal(facebookUrl.searchParams.get("client_id"), "facebook-app");
  assert.equal(
    facebookUrl.searchParams.get("redirect_uri"),
    "https://api.example.com/api/auth/oauth/facebook/callback"
  );
  assert.equal(facebookUrl.searchParams.get("response_type"), "code");
  assert.equal(facebookUrl.searchParams.get("state"), facebookState);

  const appleState = oauthService.createOAuthState({ provider: "apple", intent: "login", surface: "customer" });
  const appleUrl = new URL(oauthService.buildAuthorizationUrl("apple", appleState, { nonce: "apple-nonce" }));
  assert.equal(appleUrl.origin, "https://appleid.apple.com");
  assert.equal(appleUrl.pathname, "/auth/authorize");
  assert.equal(appleUrl.searchParams.get("client_id"), "com.getprio.web");
  assert.equal(appleUrl.searchParams.get("redirect_uri"), "https://api.example.com/api/auth/oauth/apple/callback");
  assert.equal(appleUrl.searchParams.get("response_mode"), "form_post");
  assert.equal(appleUrl.searchParams.get("nonce"), "apple-nonce");
});

test("oauth callbacks use the API origin exactly once and normalize provider verification claims", async () => {
  const oauthService = requireWithMocks("../src/services/oauthService.js", {
    "../config/env": {
      googleClientId: "google-client",
      googleClientSecret: "google-secret",
      facebookAppId: "facebook-app",
      facebookAppSecret: "facebook-secret",
      serverUrl: "https://api.example.com/api",
      appBaseUrl: "https://app.example.com",
      oauthCallbackPath: "/oauth/callback",
      oauthStateTtlMinutes: 10,
      jwtSecret: "test-secret",
      appleClientId: "",
      appleTeamId: "",
      appleKeyId: "",
      applePrivateKey: ""
    }
  });

  const state = oauthService.createOAuthState({ provider: "google", intent: "login" });
  const url = new URL(oauthService.buildAuthorizationUrl("google", state));
  assert.equal(url.searchParams.get("redirect_uri"), "https://api.example.com/api/auth/oauth/google/callback");

  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (url === "https://oauth2.googleapis.com/token") {
      return { ok: true, text: async () => JSON.stringify({ access_token: "token" }) };
    }
    assert.equal(url, "https://openidconnect.googleapis.com/v1/userinfo");
    return { ok: true, text: async () => JSON.stringify({ sub: "google-user", email: "user@example.com", email_verified: "false" }) };
  };
  try {
    const profile = await oauthService.exchangeCodeForProfile({ provider: "google", code: "code" });
    assert.equal(profile.emailVerified, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test("oauth code exchange preserves the callback URI used by mobile authorization", async () => {
  const oauthService = requireWithMocks("../src/services/oauthService.js", {
    "../config/env": {
      googleClientId: "google-client",
      googleClientSecret: "google-secret",
      facebookAppId: "facebook-app",
      facebookAppSecret: "facebook-secret",
      serverUrl: "https://api.example.com",
      appBaseUrl: "https://app.example.com",
      oauthCallbackPath: "/oauth/callback",
      oauthStateTtlMinutes: 10,
      jwtSecret: "test-secret"
    }
  });
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url) === "https://oauth2.googleapis.com/token") {
      return { ok: true, text: async () => JSON.stringify({ access_token: "google-access" }) };
    }
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo") {
      return { ok: true, text: async () => JSON.stringify({ sub: "google-user", email: "google@example.com", email_verified: true }) };
    }
    if (String(url).startsWith("https://graph.facebook.com/oauth/access_token")) {
      return { ok: true, text: async () => JSON.stringify({ access_token: "facebook-access" }) };
    }
    if (String(url).startsWith("https://graph.facebook.com/me")) {
      return { ok: true, text: async () => JSON.stringify({ id: "facebook-user", email: "facebook@example.com", name: "Facebook User" }) };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    await oauthService.exchangeCodeForProfile({
      provider: "google",
      code: "google-code",
      redirectUri: "https://api.example.com/api/v1/mobile/auth/oauth/google/callback"
    });
    await oauthService.exchangeCodeForProfile({
      provider: "facebook",
      code: "facebook-code",
      redirectUri: "https://api.example.com/api/v1/mobile/auth/oauth/facebook/callback"
    });
  } finally {
    global.fetch = originalFetch;
  }

  const googleBody = new URLSearchParams(requests[0].options.body);
  assert.equal(googleBody.get("redirect_uri"), "https://api.example.com/api/v1/mobile/auth/oauth/google/callback");
  const facebookUrl = new URL(requests[2].url);
  assert.equal(facebookUrl.searchParams.get("redirect_uri"), "https://api.example.com/api/v1/mobile/auth/oauth/facebook/callback");
});

test("oauth service rejects unsupported or expired OAuth state", () => {
  const oauthService = requireWithMocks("../src/services/oauthService.js", {
    "../config/env": {
      googleClientId: "google-client",
      googleClientSecret: "google-secret",
      facebookAppId: "facebook-app",
      facebookAppSecret: "facebook-secret",
      serverUrl: "https://api.example.com",
      appBaseUrl: "https://app.example.com",
      oauthCallbackPath: "/oauth/callback",
      oauthStateTtlMinutes: 10,
      jwtSecret: "test-secret"
    }
  });

  assert.throws(() => oauthService.buildAuthorizationUrl("github", "state"), {
    message: "Unsupported OAuth provider."
  });

  assert.throws(() => oauthService.readOAuthState(""), {
    message: "Missing OAuth state."
  });

  assert.throws(() => oauthService.readOAuthState("not-a-valid-jwt"), {
    message: "OAuth session expired. Please try again."
  });
});

test("oauth service verifies Apple identity and exchanges the authorization code", async () => {
  const signingKey = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const applePrivateKey = signingKey.privateKey.export({ type: "pkcs8", format: "pem" });
  const rsaKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyId = "apple-key";
  const nonce = "nonce-value";
  const identityToken = jwt.sign(
    {
      iss: "https://appleid.apple.com",
      aud: "com.getprio.getprioMobile",
      sub: "apple-user-1",
      nonce,
      email: "relay@privaterelay.appleid.com",
      email_verified: "true"
    },
    rsaKey.privateKey,
    { algorithm: "RS256", keyid: keyId }
  );
  const oauthService = requireWithMocks("../src/services/oauthService.js", {
    "../config/env": {
      googleClientId: "",
      googleClientSecret: "",
      facebookAppId: "",
      facebookAppSecret: "",
      appleClientId: "com.getprio.getprioMobile",
      appleWebClientId: "online.getprio.web",
      appleTeamId: "apple-team",
      appleKeyId: keyId,
      applePrivateKey: `"${applePrivateKey.replace(/\n/g, "\\n")}"`,
      serverUrl: "https://api.example.com",
      appBaseUrl: "https://app.example.com",
      oauthCallbackPath: "/oauth/callback",
      oauthStateTtlMinutes: 10,
      jwtSecret: "test-secret"
    }
  });
  const originalFetch = global.fetch;
  let nativeTokenRequest;
  global.fetch = async (url, options) => {
    if (url === "https://appleid.apple.com/auth/keys") {
      return { ok: true, text: async () => JSON.stringify({ keys: [{ ...rsaKey.publicKey.export({ format: "jwk" }), kid: keyId, alg: "RS256", use: "sig" }] }) };
    }
    assert.equal(url, "https://appleid.apple.com/auth/token");
    nativeTokenRequest = options;
    return { ok: true, text: async () => JSON.stringify({ id_token: identityToken }) };
  };
  try {
    const profile = await oauthService.exchangeAppleCredential({
      identityToken,
      authorizationCode: "authorization-code",
      nonce,
      givenName: "Apple",
      familyName: "Customer"
    });
    assert.deepEqual(profile, {
      provider: "apple",
      providerUserId: "apple-user-1",
      email: "relay@privaterelay.appleid.com",
      emailVerified: true,
      name: "Apple Customer"
    });
    assert.equal(new URLSearchParams(nativeTokenRequest.body).has("redirect_uri"), false);
    assert.equal(new URLSearchParams(nativeTokenRequest.body).get("client_id"), "com.getprio.getprioMobile");
    const nativeSecret = jwt.verify(new URLSearchParams(nativeTokenRequest.body).get("client_secret"), crypto.createPublicKey(applePrivateKey), { algorithms: ["ES256"], audience: "https://appleid.apple.com", issuer: "apple-team" });
    assert.equal(nativeSecret.sub, "com.getprio.getprioMobile");
  } finally {
    global.fetch = originalFetch;
  }
});

test("Apple web flow binds authorization, exchange and token audience to web identity", async () => {
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const nonce = "web-nonce";
  let token = jwt.sign({ iss: "https://appleid.apple.com", aud: "online.getprio.web", sub: "web-user", nonce }, rsa.privateKey, { algorithm: "RS256", keyid: "key" });
  const oauth = requireWithMocks("../src/services/oauthService.js", { "../config/env": {
    appleClientId: "com.getprio.getprioMobile", appleWebClientId: "online.getprio.web",
    appleTeamId: "team", appleKeyId: "key", applePrivateKey: ec.privateKey.export({ type: "pkcs8", format: "pem" }),
    serverUrl: "https://api.example.com"
  } });
  assert.equal(new URL(oauth.buildAuthorizationUrl("apple", "state")).searchParams.get("client_id"), "online.getprio.web");
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (url === "https://appleid.apple.com/auth/keys") return { ok: true, text: async () => JSON.stringify({ keys: [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "key" }] }) };
    assert.equal(url, "https://appleid.apple.com/auth/token");
    const body = new URLSearchParams(options.body);
    assert.equal(body.get("client_id"), "online.getprio.web");
    const clientSecret = jwt.verify(body.get("client_secret"), ec.publicKey, { algorithms: ["ES256"], audience: "https://appleid.apple.com", issuer: "team" });
    assert.equal(clientSecret.sub, "online.getprio.web");
    assert.equal(body.get("redirect_uri"), "https://api.example.com/callback");
    return { ok: true, text: async () => JSON.stringify({ id_token: token }) };
  };
  try {
    const profile = await oauth.exchangeCodeForProfile({ provider: "apple", code: "code", redirectUri: "https://api.example.com/callback", nonce });
    assert.equal(profile.providerUserId, "web-user");
    token = jwt.sign({ iss: "https://appleid.apple.com", aud: "com.getprio.getprioMobile", sub: "web-user", nonce }, rsa.privateKey, { algorithm: "RS256", keyid: "key" });
    await assert.rejects(oauth.exchangeCodeForProfile({ provider: "apple", code: "code", redirectUri: "https://api.example.com/callback", nonce }), /could not be verified/);
  } finally { global.fetch = originalFetch; }
});

test("Apple web-only configuration cannot enable native credentials", async () => {
  const oauth = requireWithMocks("../src/services/oauthService.js", { "../config/env": {
    appleClientId: "", appleWebClientId: "online.getprio.web", appleTeamId: "team", appleKeyId: "key", applePrivateKey: "private"
  } });
  assert.equal(oauth.buildProviderAvailability().apple, true);
  await assert.rejects(oauth.exchangeAppleCredential({ identityToken: "token", authorizationCode: "code", nonce: "nonce" }), /native sign-in is not configured/);
});

test('signed surface selects its configured callback and never transports credentials in URL', () => {
  const service = requireWithMocks('../src/services/oauthService.js', {
    '../config/env': { appBaseUrl:'http://127.0.0.1:5191',clientUrl:'http://127.0.0.1:5191',customerAppUrl:'http://127.0.0.1:5191',vendorAppUrl:'http://127.0.0.1:5192',oauthCallbackPath:'/oauth/callback',jwtSecret:'test-signature',oauthStateTtlMinutes:10 }
  });
  const signed=service.createOAuthState({surface:'customer',intent:'login',next:'/account/bookings?tab=active#today'});
  const state=service.readOAuthState(signed);const url=new URL(service.buildClientCallbackUrl({...state,token:'secret-access',refreshToken:'secret-refresh'}));
  assert.equal(url.origin,'http://127.0.0.1:5191');assert.equal(new URLSearchParams(url.hash.slice(1)).get('next'),'/account/bookings?tab=active#today');assert.ok(!url.href.includes('secret'));
  assert.equal(new URL(service.buildClientCallbackUrl({surface:'vendor',next:'/dashboard/queue?boardPairing=ABC'})).origin,'http://127.0.0.1:5192');
  assert.equal(new URLSearchParams(new URL(service.buildClientCallbackUrl({surface:'customer',next:'https://evil.example'})).hash.slice(1)).has('next'),false);
  assert.throws(()=>service.buildClientCallbackUrl({surface:'https://evil.example'}));
  const parts=signed.split('.');parts[1]=Buffer.from(JSON.stringify({...state,surface:'vendor'})).toString('base64url');assert.throws(()=>service.readOAuthState(parts.join('.')));
});

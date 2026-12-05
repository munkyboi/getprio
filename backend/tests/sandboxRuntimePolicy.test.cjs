"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { assertSandboxCredentialBoundary } = require("../src/services/sandboxRuntimePolicy");
const safe = { SANDBOX_ISOLATED_RUNTIME: "true", NODE_ENV: "production", API_ENVIRONMENT: "sandbox", DEVELOPER_WEBHOOK_DISPATCH_ENABLED: "false", SANDBOX_CONTROL_TOKEN: "isolated-token", SANDBOX_CONTROL_SOCKET: "/private/socket" };
test("accepts explicitly configured sandbox without provider credentials", () => {
  assert.doesNotThrow(() => assertSandboxCredentialBoundary(safe));
});
test("requires sandbox identity and explicitly disabled webhook dispatcher", () => {
  for (const patch of [{ SANDBOX_ISOLATED_RUNTIME: "false" }, { NODE_ENV: "development" }, { API_ENVIRONMENT: "production" }, { DEVELOPER_WEBHOOK_DISPATCH_ENABLED: "true" }, { DEVELOPER_WEBHOOK_DISPATCH_ENABLED: undefined }, { LEGACY_SHARED_SECRET_COMPATIBILITY: "true" }]) {
    assert.throws(() => assertSandboxCredentialBoundary({ ...safe, ...patch }), /unsafe/);
  }
});
test("rejects provider and control-plane credentials without exposing values", () => {
  for (const name of ["AWS_ACCESS_KEY_ID", "GOOGLE_APPLICATION_CREDENTIALS", "FCM_PRIVATE_KEY", "FCM_SANDBOX_PRIVATE_KEY", "VAPID_PRIVATE_KEY", "B2_KEY_ID", "SMTP_PASS", "RESEND_API_KEY", "SENDGRID_API_KEY", "TWILIO_AUTH_TOKEN", "PAYMONGO_SECRET_KEY", "STRIPE_SECRET_KEY", "APPLE_PRIVATE_KEY", "FACEBOOK_APP_SECRET", "TURNSTILE_SECRET_KEY", "PLATFORM_RELEASE_EVIDENCE_SECRET", "SANDBOX_CONTROL_DATABASE_URL"]) {
    assert.throws(() => assertSandboxCredentialBoundary({ ...safe, [name]: "sensitive-value" }), (error) => !error.message.includes("sensitive-value"));
  }
});

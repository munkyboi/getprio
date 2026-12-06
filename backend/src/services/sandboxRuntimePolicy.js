"use strict";

// This validates one configuration boundary only. It does not block network
// access, ambient credential files, worker execution or prove DB isolation.
const PROVIDER_PREFIXES = Object.freeze([
  "AWS_", "AZURE_", "B2_", "FCM_", "FIREBASE_", "GOOGLE_", "VAPID_",
  "TWILIO_", "SMTP_", "SENDGRID_", "RESEND_", "PAYMONGO_", "STRIPE_",
  "APPLE_", "FACEBOOK_", "TURNSTILE_"
]);
const CONTROL_ONLY = Object.freeze(["SANDBOX_CONTROL_DATABASE_URL", "SANDBOX_CONTROL_SOCKET_DIR", "SANDBOX_CONTROL_GROUP_ID", "PLATFORM_RELEASE_EVIDENCE_SECRET"]);

function assertSandboxCredentialBoundary(source) {
  if (!source || source.SANDBOX_ISOLATED_RUNTIME !== "true" || source.NODE_ENV !== "production" ||
      source.API_ENVIRONMENT !== "sandbox" || source.DEVELOPER_WEBHOOK_DISPATCH_ENABLED !== "false" ||
      source.LEGACY_SHARED_SECRET_COMPATIBILITY === "true") {
    throw new Error("Sandbox runtime configuration is unsafe.");
  }
  for (const [name, value] of Object.entries(source)) {
    if ((PROVIDER_PREFIXES.some((prefix) => name.startsWith(prefix)) || CONTROL_ONLY.includes(name)) &&
        value !== undefined && value !== null && String(value).trim() !== "") {
      throw new Error("Sandbox runtime configuration is unsafe.");
    }
  }
}
module.exports = { assertSandboxCredentialBoundary };

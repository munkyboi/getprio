import path from "path";
import dotenv from "dotenv";
import { resolveMobileQrBaseUrl } from "./mobileQrBaseUrl.js";
import { resolveDeveloperWebhookConfig } from "./developerWebhookConfig.js";
import { useLegacySharedSecretCompatibility } from "./legacySharedSecretCompatibility.js";
import {
  resolveSandboxTestFlightPublicUrl
} from "./sandboxDistributionLinks.js";

export { resolveMobileQrBaseUrl };

// Isolated sandbox configuration comes only from its verified process environment.
const isolatedSandboxRuntime = process.env.SANDBOX_ISOLATED_RUNTIME === "true";
const rootEnvPath = path.resolve(__dirname, "../../../.env");
if (!isolatedSandboxRuntime) dotenv.config({ path: rootEnvPath });

const backendEnvPath = path.resolve(__dirname, "../../.env");
if (!isolatedSandboxRuntime) dotenv.config({ path: backendEnvPath, override: false });
// Explicit local surface profiles are fully pinned by the guarded launcher.
// Re-reading an overriding worktree file after validation would change its identity.
if (!process.env.LOCAL_API_PROFILE && !isolatedSandboxRuntime) {
  dotenv.config({ path: path.resolve(__dirname, "../../../.env.local"), override: true });
  dotenv.config({ path: path.resolve(__dirname, "../../.env.local"), override: true });
}

export const port = Number(process.env.PORT || process.env.BACKEND_PORT || 5001);
const frontendPort = Number(process.env.FRONTEND_PORT || 5173);
const platformDashboardPort = Number(process.env.PLATFORM_DASHBOARD_PORT || 7100);

export const nodeEnv = process.env.NODE_ENV || "development";
export function resolveApiEnvironment(source: NodeJS.ProcessEnv = process.env): string {
  return source.API_ENVIRONMENT || "production";
}
export const apiEnvironment = resolveApiEnvironment();
export const databaseUrl =
  process.env.DATABASE_URL || "postgresql://prio:prio@127.0.0.1:5432/prio_queue";
export const databaseSsl = process.env.DATABASE_SSL === "true";
export const databaseSslCa = process.env.DATABASE_SSL_CA || "";
export const databaseSslCaFile = process.env.DATABASE_SSL_CA_FILE || "";
export const jwtSecret = process.env.JWT_SECRET || "change-me";
export const serverUrl = process.env.SERVER_URL || `http://localhost:${port}`;
export const clientUrl = process.env.CLIENT_URL || `http://localhost:${frontendPort}`;
export const appBaseUrl = process.env.APP_BASE_URL || `http://localhost:${frontendPort}`;
export const customerAppUrl = process.env.CUSTOMER_APP_URL || "";
// Keep the first-party Vendor origin available for production CORS even when
// the deployment environment omits the optional per-surface override.
export const vendorAppUrl = process.env.VENDOR_APP_URL || (
  nodeEnv === "production" ? "https://vendor.getprio.online" : ""
);
export const marketingUrl = process.env.MARKETING_URL || "";
export const localApiProfile = process.env.LOCAL_API_PROFILE || "";
export const localApiOrigin = process.env.LOCAL_API_ORIGIN || "";
export const emailAssetBaseUrl = process.env.EMAIL_ASSET_BASE_URL || appBaseUrl;
export const mobileQrBaseUrl = resolveMobileQrBaseUrl(process.env, appBaseUrl, frontendPort);
export const mobilePaymentReturnUrl = process.env.MOBILE_PAYMENT_RETURN_URL || "";
export const platformDashboardUrl =
  process.env.PLATFORM_DASHBOARD_URL || `http://localhost:${platformDashboardPort}`;
export const developerPortalUrl = process.env.DEVELOPER_PORTAL_URL || (
  nodeEnv === "production" ? "https://developers.getprio.online" : "http://localhost:5174"
);
export const sandboxTestFlightPublicUrl = resolveSandboxTestFlightPublicUrl();
export const appTimezone = process.env.APP_TIMEZONE || "Asia/Manila";
export const oauthCallbackPath = process.env.OAUTH_CALLBACK_PATH || "/oauth/callback";
export const oauthStateTtlMinutes = Number(process.env.OAUTH_STATE_TTL_MINUTES || 10);
export const accessTokenTtlMinutes = Number(process.env.ACCESS_TOKEN_TTL_MINUTES || 15);
export const refreshTokenTtlDaysCustomer = Number(
  process.env.REFRESH_TOKEN_TTL_DAYS_CUSTOMER || 30
);
export const refreshTokenTtlDaysVendorStaff = Number(
  process.env.REFRESH_TOKEN_TTL_DAYS_VENDOR_STAFF || 14
);
export const refreshTokenTtlDaysVendorAdmin = Number(
  process.env.REFRESH_TOKEN_TTL_DAYS_VENDOR_ADMIN || 7
);
export const refreshTokenTtlDaysPlatformAdmin = Number(
  process.env.REFRESH_TOKEN_TTL_DAYS_PLATFORM_ADMIN || 7
);
export const loginLockoutThreshold = Number(process.env.LOGIN_LOCKOUT_THRESHOLD || 5);
export const loginLockoutWindowMinutes = Number(
  process.env.LOGIN_LOCKOUT_WINDOW_MINUTES || 15
);
export const loginLockoutDurationMinutes = Number(
  process.env.LOGIN_LOCKOUT_DURATION_MINUTES || 15
);
export const passwordResetTtlMinutes = Number(process.env.PASSWORD_RESET_TTL_MINUTES || 30);
export const googleClientId = process.env.GOOGLE_CLIENT_ID || "";
export const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET || "";
export const facebookAppId = process.env.FACEBOOK_APP_ID || "";
export const facebookAppSecret = process.env.FACEBOOK_APP_SECRET || "";
export const appleClientId = process.env.APPLE_CLIENT_ID || "";
export const appleWebClientId = process.env.APPLE_WEB_CLIENT_ID || "";
export const appleTeamId = process.env.APPLE_TEAM_ID || "";
export const appleKeyId = process.env.APPLE_KEY_ID || "";
export const applePrivateKey = (process.env.APPLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
export const smtpHost = process.env.SMTP_HOST || "";
export const smtpPort = Number(process.env.SMTP_PORT || 587);
export const smtpSecure = process.env.SMTP_SECURE === "true";
export const smtpUser = process.env.SMTP_USER || "";
export const smtpPass = process.env.SMTP_PASS || "";
export const resendApiKey = process.env.RESEND_API_KEY || "";
export const resendFromEmail = process.env.RESEND_FROM_EMAIL || "";
export const resendFromName = process.env.RESEND_FROM_NAME || "GetPrio";
export const resendApiUrl = process.env.RESEND_API_URL || "https://api.resend.com/emails";
export const sendgridApiKey = process.env.SENDGRID_API_KEY || "";
export const sendgridFromEmail = process.env.SENDGRID_FROM_EMAIL || "";
export const sendgridFromName = process.env.SENDGRID_FROM_NAME || "GetPrio";
export const sendgridApiUrl =
  process.env.SENDGRID_API_URL || "https://api.sendgrid.com/v3/mail/send";
export const smsAccountSid = process.env.TWILIO_ACCOUNT_SID || "";
export const smsAuthToken = process.env.TWILIO_AUTH_TOKEN || "";
export const smsFromNumber = process.env.TWILIO_FROM_NUMBER || "";
export function resolvePaymongoMode(source: NodeJS.ProcessEnv = process.env): "sandbox" | "live" {
  const configured = String(source.PAYMONGO_MODE || "").trim().toLowerCase();
  if (configured && configured !== "sandbox" && configured !== "live") {
    throw new Error("PAYMONGO_MODE must be either sandbox or live.");
  }
  if (configured) return configured === "sandbox" ? "sandbox" : "live";
  if (String(source.PAYMONGO_SECRET_KEY || "").startsWith("sk_test_")) return "sandbox";
  if (source.PAYMONGO_SANDBOX_SECRET_KEY && !source.PAYMONGO_LIVE_SECRET_KEY) return "sandbox";
  return "live";
}

export const paymongoMode = resolvePaymongoMode();
export function resolvePaymongoCredentials(
  source: NodeJS.ProcessEnv = process.env,
  mode: "sandbox" | "live" = resolvePaymongoMode(source),
) {
  const selectedSecretKey = mode === "sandbox"
    ? source.PAYMONGO_SANDBOX_SECRET_KEY
    : source.PAYMONGO_LIVE_SECRET_KEY;
  const selectedWebhookSecret = mode === "sandbox"
    ? source.PAYMONGO_SANDBOX_WEBHOOK_SECRET
    : source.PAYMONGO_LIVE_WEBHOOK_SECRET;

  return {
    secretKey: selectedSecretKey || source.PAYMONGO_SECRET_KEY || "",
    webhookSecret: selectedWebhookSecret || source.PAYMONGO_WEBHOOK_SECRET || "",
  };
}

const paymongoCredentials = resolvePaymongoCredentials();
export const paymongoSecretKey = paymongoCredentials.secretKey;
if (paymongoSecretKey.startsWith("sk_") && !paymongoSecretKey.startsWith(paymongoMode === "sandbox" ? "sk_test_" : "sk_live_")) {
  throw new Error(`Selected PayMongo secret key does not match PAYMONGO_MODE=${paymongoMode}.`);
}
export const paymongoApiUrl = process.env.PAYMONGO_API_URL || "https://api.paymongo.com/v1";
export const paymongoWebhookSecret = paymongoCredentials.webhookSecret;
export const paymongoPaymentMethodTypes = (
  process.env.PAYMONGO_PAYMENT_METHOD_TYPES || "card"
)
  .split(",")
  .map((method) => method.trim())
  .filter(Boolean);
export const turnstileSecretKey = process.env.TURNSTILE_SECRET_KEY || "";
export const notificationCooldownMinutes = Number(
  process.env.NOTIFICATION_COOLDOWN_MINUTES || 30
);
export const queueRecoveryGraceMinutes = Number(
  process.env.QUEUE_RECOVERY_GRACE_MINUTES || 30
);
export const waitTimePredictionCaptureEnabled =
  process.env.WAIT_TIME_PREDICTION_CAPTURE_ENABLED === "true";
export const b2S3Endpoint = process.env.B2_S3_ENDPOINT || "";
export const b2Region = process.env.B2_REGION || "us-east-005";
export const b2BucketPublicBoard = process.env.B2_BUCKET_PUBLIC_BOARD || "";
export const b2BucketPaymentProof = process.env.B2_BUCKET_PAYMENT_PROOF || "";
export const b2KeyId = process.env.B2_KEY_ID || "";
export const b2ApplicationKey = process.env.B2_APPLICATION_KEY || "";
export const b2PublicBaseUrl = process.env.B2_PUBLIC_BASE_URL || "";
export const vapidPublicKey = process.env.VAPID_PUBLIC_KEY || "";
export const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || "";
export const vapidSubject = process.env.VAPID_SUBJECT || "mailto:admin@getprio.local";
export const fcmProjectId = process.env.FCM_PROJECT_ID || "";
export const fcmClientEmail = process.env.FCM_CLIENT_EMAIL || "";
export const fcmPrivateKey = (process.env.FCM_PRIVATE_KEY || "").replace(/\\n/g, "\n");
export const fcmSandboxProjectId = process.env.FCM_SANDBOX_PROJECT_ID || "";
export const fcmSandboxClientEmail = process.env.FCM_SANDBOX_CLIENT_EMAIL || "";
export const fcmSandboxPrivateKey = (process.env.FCM_SANDBOX_PRIVATE_KEY || "").replace(/\\n/g, "\n");
export const rolloutCohort = process.env.ROLLOUT_COHORT || "off";
export const csrfSecret = process.env.CSRF_SECRET || jwtSecret;
export const authCookieSecure = process.env.AUTH_COOKIE_SECURE
  ? process.env.AUTH_COOKIE_SECURE === "true"
  : nodeEnv === "production";
export const authBearerCompatibilityEnabled =
  process.env.AUTH_BEARER_COMPATIBILITY_ENABLED !== "false";
export const sessionInactivityMinutes = Number(process.env.SESSION_INACTIVITY_MINUTES || 10080);
export const developerSessionNoExpiry = nodeEnv !== "production" && process.env.DEVELOPER_SESSION_NO_EXPIRY === "true";
export const developerSessionNoExpiryDays = Number(process.env.DEVELOPER_SESSION_NO_EXPIRY_DAYS || 3650);
export const mfaEncryptionSecret = process.env.MFA_ENCRYPTION_SECRET || jwtSecret;
export const mfaRecoveryPepper = process.env.MFA_RECOVERY_PEPPER || jwtSecret;
export const developerApiKeyPepper = process.env.DEVELOPER_API_KEY_PEPPER || jwtSecret;
export const productionLike = nodeEnv === "production" || nodeEnv === "staging";
const placeholderSecrets = new Set(["", "change-me", "changeme", "secret", "default", "test"]);
function isWeakProductionSecret(value: string): boolean {
  const normalized = String(value || "").trim();
  return normalized.length < 32 || placeholderSecrets.has(normalized.toLowerCase()) ||
    /^change[_-]?this(?:[_-]|$)/i.test(normalized);
}
export function assertProductionSecrets(): void {
  if (!productionLike) return;
  if (isWeakProductionSecret(jwtSecret)) {
    throw new Error("JWT_SECRET must be explicitly configured in production-like environments.");
  }
  const dedicated: Array<[string, string]> = [
    ["CSRF_SECRET", csrfSecret],
    ["MFA_ENCRYPTION_SECRET", mfaEncryptionSecret],
    ["MFA_RECOVERY_PEPPER", mfaRecoveryPepper],
    ["DEVELOPER_API_KEY_PEPPER", developerApiKeyPepper]
  ];
  if (useLegacySharedSecretCompatibility(process.env, dedicated)) return;
  const seen = new Set([jwtSecret]);
  for (const [name, value] of dedicated) {
    if (isWeakProductionSecret(value) || seen.has(value)) {
      throw new Error(`${name} must be a dedicated secret in production-like environments.`);
    }
    seen.add(value);
  }
}
assertProductionSecrets();
export const developerApiReadRateLimitPerMinute = Number(process.env.DEVELOPER_API_READ_RATE_LIMIT_PER_MINUTE || 600);
export const developerApiWriteRateLimitPerMinute = Number(process.env.DEVELOPER_API_WRITE_RATE_LIMIT_PER_MINUTE || 120);
const developerWebhookConfig = resolveDeveloperWebhookConfig(process.env, nodeEnv);

const env = {
  nodeEnv,
  apiEnvironment,
  port,
  databaseUrl,
  databaseSsl,
  databaseSslCa,
  databaseSslCaFile,
  jwtSecret,
  serverUrl,
  clientUrl,
  appBaseUrl,
  customerAppUrl,
  vendorAppUrl,
  marketingUrl,
  localApiProfile,
  localApiOrigin,
  emailAssetBaseUrl,
  mobileQrBaseUrl,
  mobilePaymentReturnUrl,
  platformDashboardUrl,
  developerPortalUrl,
  sandboxTestFlightPublicUrl,
  appTimezone,
  oauthCallbackPath,
  oauthStateTtlMinutes,
  accessTokenTtlMinutes,
  refreshTokenTtlDaysCustomer,
  refreshTokenTtlDaysVendorStaff,
  refreshTokenTtlDaysVendorAdmin,
  refreshTokenTtlDaysPlatformAdmin,
  loginLockoutThreshold,
  loginLockoutWindowMinutes,
  loginLockoutDurationMinutes,
  passwordResetTtlMinutes,
  googleClientId,
  googleClientSecret,
  facebookAppId,
  facebookAppSecret,
  appleClientId,
  appleWebClientId,
  appleTeamId,
  appleKeyId,
  applePrivateKey,
  smtpHost,
  smtpPort,
  smtpSecure,
  smtpUser,
  smtpPass,
  resendApiKey,
  resendFromEmail,
  resendFromName,
  resendApiUrl,
  sendgridApiKey,
  sendgridFromEmail,
  sendgridFromName,
  sendgridApiUrl,
  smsAccountSid,
  smsAuthToken,
  smsFromNumber,
  paymongoMode,
  paymongoSecretKey,
  paymongoApiUrl,
  paymongoWebhookSecret,
  paymongoPaymentMethodTypes,
  turnstileSecretKey,
  notificationCooldownMinutes,
  queueRecoveryGraceMinutes,
  waitTimePredictionCaptureEnabled,
  b2S3Endpoint,
  b2Region,
  b2BucketPublicBoard,
  b2BucketPaymentProof,
  b2KeyId,
  b2ApplicationKey,
  b2PublicBaseUrl,
  vapidPublicKey,
  vapidPrivateKey,
  vapidSubject,
  fcmProjectId,
  fcmClientEmail,
  fcmPrivateKey,
  fcmSandboxProjectId,
  fcmSandboxClientEmail,
  fcmSandboxPrivateKey,
  rolloutCohort,
  csrfSecret,
  authCookieSecure,
  authBearerCompatibilityEnabled,
  sessionInactivityMinutes,
  developerSessionNoExpiry,
  developerSessionNoExpiryDays,
  mfaEncryptionSecret,
  mfaRecoveryPepper,
  developerApiKeyPepper,
  developerApiReadRateLimitPerMinute,
  developerApiWriteRateLimitPerMinute,
  ...developerWebhookConfig
};

export default env;

const db = require("../config/db");
const repository = require("../repositories/platformRateLimitPolicy");
const securityAuditService = require("./securityAuditService");
const { isLocalDevelopmentProfile } = require("./localRateLimitPolicy");

const LOCAL_PREVIEW = isLocalDevelopmentProfile(process.env);
const BASELINE_LIMIT = LOCAL_PREVIEW ? 10000 : 1000;
const MAX_LIMIT = LOCAL_PREVIEW ? 20000 : 5000;
const WINDOW_MINUTES = 15;
const MAX_DURATION_MINUTES = 60;
const CACHE_MS = 2000;
let cached = null;

function fail(message, statusCode, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  throw error;
}

function asStatus(row, now = Date.now()) {
  const expiresAt = row?.expires_at ? new Date(row.expires_at) : null;
  const active = Number.isInteger(row?.override_limit) && row.override_limit >= BASELINE_LIMIT &&
    row.override_limit <= MAX_LIMIT && expiresAt && Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() > now;
  return {
    baselineLimit: BASELINE_LIMIT,
    maxLimit: MAX_LIMIT,
    windowMinutes: WINDOW_MINUTES,
    maxDurationMinutes: MAX_DURATION_MINUTES,
    revision: Number(row?.revision || 0),
    overrideLimit: active ? row.override_limit : null,
    effectiveLimit: active ? row.override_limit : BASELINE_LIMIT,
    expiresAt: active ? expiresAt.toISOString() : null,
    updatedAt: row?.updated_at || null,
    reason: row?.change_reason || null
  };
}

async function effectiveLimit() {
  const now = Date.now();
  if (cached && cached.refreshBy > now) return asStatus(cached.row, now).effectiveLimit;
  try {
    const row = await repository.read();
    cached = { row, refreshBy: now + CACHE_MS };
    return asStatus(row, now).effectiveLimit;
  } catch {
    // A broken or unavailable policy store must never remove the baseline guard.
    cached = null;
    return BASELINE_LIMIT;
  }
}

async function getStatus() {
  return asStatus(await repository.read());
}

function validateExpectedRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("A current policy revision is required.", 400, "INVALID_POLICY_REVISION");
  return value;
}

function validateReason(value) {
  if (typeof value !== "string" || [...value].some((character) => character.codePointAt(0) < 32 || character.codePointAt(0) === 127)) {
    fail("Enter an audit reason between 8 and 500 characters.", 400, "INVALID_REASON");
  }
  const reason = value.trim().replace(/\s+/g, " ");
  if (reason.length < 8 || reason.length > 500) fail("Enter an audit reason between 8 and 500 characters.", 400, "INVALID_REASON");
  return reason;
}

async function change({ limit, durationMinutes, expectedRevision, reason, actorId, sessionId, reset = false }) {
  validateExpectedRevision(expectedRevision);
  const auditReason = validateReason(reason);
  if (!reset && (!Number.isInteger(limit) || limit < BASELINE_LIMIT || limit > MAX_LIMIT ||
    !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > MAX_DURATION_MINUTES)) {
    fail(`Choose ${BASELINE_LIMIT}-${MAX_LIMIT} requests and 1-${MAX_DURATION_MINUTES} minutes.`, 400, "INVALID_RATE_LIMIT_POLICY");
  }
  if (reset && (limit !== undefined || durationMinutes !== undefined)) fail("Reset does not accept an override.", 400, "INVALID_RATE_LIMIT_POLICY");

  const result = await db.withTransaction(async (client) => {
    const previous = await repository.read({ client, lock: true });
    if (!previous) fail("Rate-limit policy is unavailable.", 503, "RATE_LIMIT_POLICY_UNAVAILABLE");
    if (Number(previous.revision) !== expectedRevision) fail("Rate-limit policy changed. Refresh and try again.", 409, "POLICY_REVISION_CONFLICT");
    const next = await repository.write({
      limit: reset ? null : limit,
      durationMinutes: reset ? null : durationMinutes,
      reason: auditReason,
      actorId
    }, client);
    const beforeState = asStatus(previous);
    const afterState = asStatus(next);
    await securityAuditService.record({
      actorId, actorRole: "platform_admin", sessionId,
      action: reset ? "platform.api_rate_limit.reset" : "platform.api_rate_limit.update",
      resourceType: "platform_api_rate_limit_policy", resourceId: "global",
      reason: auditReason, outcome: "success",
      beforeState: { revision: beforeState.revision, limit: beforeState.effectiveLimit, expiresAt: beforeState.expiresAt },
      afterState: { revision: afterState.revision, limit: afterState.effectiveLimit, expiresAt: afterState.expiresAt }
    }, { client });
    return afterState;
  });
  cached = null;
  return result;
}

module.exports = { BASELINE_LIMIT, MAX_LIMIT, WINDOW_MINUTES, MAX_DURATION_MINUTES, asStatus, effectiveLimit, getStatus, change };

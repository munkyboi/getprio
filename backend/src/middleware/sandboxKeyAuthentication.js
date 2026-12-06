"use strict";

// Sandbox-only middleware. Callers must mount it exclusively on the isolated
// sandbox API and supply a sandbox-database-backed rate limiter.
function createSandboxKeyAuthentication({ lookup, project, consume }) {
  if (typeof lookup !== "function" || typeof project !== "function" || typeof consume !== "function") throw new TypeError("Sandbox lookup, projection and rate limiter are required.");
  function error(message, code, statusCode) {
    return Object.assign(new Error(message), { code, statusCode });
  }
  return async function sandboxKeyAuthentication(req, res, next) {
    const legacy = String(req.headers["x-api-key"] || "").trim();
    const authorization = String(req.headers.authorization || "").trim();
    if (legacy && authorization) return next(error("Use one API authentication transport per request.", "API_AUTH_AMBIGUOUS", 400));
    let key = legacy;
    if (authorization) {
      const match = /^Bearer\s+(\S+)$/i.exec(authorization);
      if (!match) return next(error("API key is not valid for this environment.", "API_KEY_INVALID", 401));
      key = match[1];
    }
    if (!key) return next(error("API key required.", "API_KEY_REQUIRED", 401));
    if (!/^gpk_sbx_[A-Za-z0-9_-]{1,128}$/.test(key)) return next(error("API key is not valid for this environment.", "API_KEY_INVALID", 401));
    let identity;
    try { identity = await lookup(key); } catch { return next(error("Sandbox authorization is unavailable.", "SANDBOX_AUTH_UNAVAILABLE", 503)); }
    if (!identity) return next(error("API key is not valid for this environment.", "API_KEY_INVALID", 401));
    const fields = ["id", "projectId", "createdByUserId"];
    const strings = (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0);
    if (identity.environment !== "sandbox" || !fields.every((field) => typeof identity[field] === "string" && identity[field]) ||
        !strings(identity.scopes) || !strings(identity.profileSlugs) ||
        identity.profileAccess !== (identity.profileSlugs.length ? "selected" : "all")) {
      return next(error("Sandbox authorization is unavailable.", "SANDBOX_AUTH_UNAVAILABLE", 503));
    }
    // Projection is sandbox-local data only; authority must be checked on
    // every request before it can be created or reused.
    try { await project(identity); } catch { return next(error("Sandbox authorization is unavailable.", "SANDBOX_AUTH_UNAVAILABLE", 503)); }
    const kind = ["GET", "HEAD", "OPTIONS"].includes(String(req.method || "").toUpperCase()) ? "read" : "write";
    try {
      const rate = await consume({ projectId: identity.projectId, environment: "sandbox", kind });
      if (!rate || !Number.isSafeInteger(rate.limit) || rate.limit < 1 || !Number.isSafeInteger(rate.remaining) || rate.remaining < 0 || rate.remaining > rate.limit || !Number.isSafeInteger(rate.windowSeconds) || rate.windowSeconds < 1) throw new Error("Invalid rate result.");
      res.setHeader("RateLimit-Limit", String(rate.limit));
      res.setHeader("RateLimit-Remaining", String(rate.remaining));
      res.setHeader("RateLimit-Reset", String(Math.ceil(Date.now() / 1000) + rate.windowSeconds));
    } catch (failure) {
      if (Number.isSafeInteger(failure?.retryAfterSeconds) && failure.retryAfterSeconds > 0 && failure?.rateLimit) {
        res.setHeader("Retry-After", String(failure.retryAfterSeconds));
        return next(error("Rate limit exceeded.", "RATE_LIMIT_EXCEEDED", 429));
      }
      return next(error("Sandbox authorization is unavailable.", "SANDBOX_AUTH_UNAVAILABLE", 503));
    }
    req.apiKey = { id: identity.id, projectId: identity.projectId, createdByUserId: identity.createdByUserId,
      environment: "sandbox", scopes: [...identity.scopes], profileAccess: identity.profileAccess, profileSlugs: [...identity.profileSlugs] };
    return next();
  };
}
module.exports = { createSandboxKeyAuthentication };

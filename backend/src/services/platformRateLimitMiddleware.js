const { ipKeyGenerator, rateLimit } = require("express-rate-limit");
const policy = require("./platformRateLimitPolicy");

const RECOVERY_PATH = "/api/platform/rate-limit-recovery";
const RECOVERY_PATHS = new Set([RECOVERY_PATH, "/api/v1/platform/rate-limit-recovery"]);
const RECOVERY_METHODS = new Set(["GET", "PUT", "DELETE"]);
const MUTATION_METHODS = new Set(["PUT", "DELETE"]);

function rawPath(req) {
  return String(req.originalUrl || "").split("?", 1)[0];
}

function protectedAuthPath(req) {
  return ["/api/auth", "/api/v1/auth"].some((prefix) => rawPath(req) === prefix || rawPath(req).startsWith(`${prefix}/`));
}

function recoveryPath(req) {
  return RECOVERY_PATHS.has(rawPath(req)) && RECOVERY_METHODS.has(req.method);
}

function keyGenerator(req) {
  return ipKeyGenerator(req.ip || req.socket.remoteAddress || "unknown");
}

function blocked(kind, message) {
  return (_req, res) => res.status(429).set("X-GetPrio-Rate-Limit-Class", kind)
    .set("Cache-Control", "no-store").json({ message, code: `${kind.toUpperCase().replaceAll("-", "_")}_RATE_LIMITED` });
}

function createRecoveryLimiter(options = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000, limit: options.limit || 30,
    standardHeaders: true, legacyHeaders: false, keyGenerator,
    skip: (req) => !recoveryPath(req),
    handler: blocked("platform-recovery", "Too many recovery requests. Please try again later.")
  });
}

function createRecoveryMutationLimiter(options = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000, limit: options.limit || 5,
    standardHeaders: true, legacyHeaders: false, keyGenerator,
    skip: (req) => !recoveryPath(req) || !MUTATION_METHODS.has(req.method),
    handler: blocked("platform-recovery-mutation", "Too many recovery changes. Please try again later.")
  });
}

function createAggregateLimiter(options = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: options.limit || (() => policy.effectiveLimit()),
    standardHeaders: true, legacyHeaders: false, keyGenerator,
    skip: (req) => req.method === "OPTIONS" || recoveryPath(req) || protectedAuthPath(req),
    handler: blocked("aggregate-api", "Too many requests. Please try again later.")
  });
}

module.exports = { RECOVERY_PATH, rawPath, protectedAuthPath, recoveryPath,
  createRecoveryLimiter, createRecoveryMutationLimiter, createAggregateLimiter };

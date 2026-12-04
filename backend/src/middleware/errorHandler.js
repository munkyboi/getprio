const serviceHoursError = require("../services/queueServiceHoursErrorResponse");
function errorHandler(error, req, res, _next) {
  if (error.code === 'PLATFORM_MAINTENANCE') {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '60');
  }
  const statusCode = error.statusCode || 500;
  const message = statusCode >= 500 && error.code !== 'PLATFORM_MAINTENANCE'
    ? "Internal server error."
    : (error.message || "Unexpected server error.");

  if (
    req.user
    && !["GET", "HEAD", "OPTIONS"].includes(String(req.method || "GET").toUpperCase())
    && /^\/api\/(platform|billing)(?:\/|$)/.test(String(req.originalUrl || ""))
  ) {
    const securityAuditService = require("../services/securityAuditService");
    securityAuditService.record({
      actorId: req.user._id,
      actorRole: req.user.roles?.includes("platform_admin") ? "platform_admin" : "vendor",
      sessionId: req.auth?.sessionId || null,
      action: `${String(req.method).toLowerCase()} ${String(req.route?.path || req.path || "unknown")}`,
      resourceType: "request",
      resourceId: req.context?.correlationId || "unavailable",
      reason: req.body?.reason || error.message || message,
      outcome: statusCode >= 500 ? "failure" : "denied",
      metadata: { statusCode, errorCode: error.code || null, correlationId: req.context?.correlationId || null }
    }).catch((auditError) => console.error("[security-audit-write-failed]", auditError));
  }

  if (statusCode >= 500 && error.code !== 'PLATFORM_MAINTENANCE') {
    console.error({ correlationId: req.context?.correlationId || null, error });
  }

  res.status(statusCode).json({
    message,
    ...(req.context?.correlationId ? { correlationId: req.context.correlationId } : {}),
    ...(error.code ? { code: error.code } : {}),
    ...serviceHoursError.fields(error),
    ...(error.code === "RESOURCE_POOL_REFERENCED" && error.poolDeletion ? { poolDeletion: error.poolDeletion } : {})
  });
}

module.exports = errorHandler;

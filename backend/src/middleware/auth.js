const jwt = require("jsonwebtoken");
const env = require("../config/env");
const authSessionRepository = require("../repositories/authSessions");
const userRepository = require("../repositories/users");
const permissions = require("../services/permissions");
const { userRequiresPrivilegedMfa } = require("../services/mfaService");
const { getAccessCookie, parseCookies } = require("../services/browserSessionService");
const { normalizeApiPath } = require("./apiPath");
const { assertRequestAllowed: assertSandboxTestAccountRequest } = require("../services/sandboxTestAccountAccess");

function isDeveloperOnlyIdentity(user) {
  const roles = new Set(user?.roles || []);
  return roles.has("developer") && !["customer", "vendor", "staff", "admin", "platform_admin"].some((role) => roles.has(role));
}

function getTokenFromRequest(req) {
  const authorization = req.headers.authorization || "";
  const bearerToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : null;
  const cookieToken = getAccessCookie(parseCookies(req.headers.cookie), env.authCookieSecure);

  if (bearerToken && cookieToken) {
    const error = new Error("Use one authentication method per request.");
    error.statusCode = 400;
    error.code = "AMBIGUOUS_AUTHENTICATION";
    throw error;
  }

  return cookieToken || bearerToken;
}

function isPrivilegedMfaRecoveryRoute(req) {
  const path = normalizeApiPath(req.originalUrl || req.url);
  return [
    "/auth/me",
    "/auth/logout",
    "/auth/mfa/enrollment/start",
    "/auth/mfa/enrollment/confirm",
    "/auth/mfa/enrollment/cancel",
    "/auth/mfa/step-up"
  ].includes(path);
}

async function loadAuthenticatedUser(req, strict, { touchSession = true } = {}) {
  const token = getTokenFromRequest(req);
  if (!token) {
    if (strict) {
      const error = new Error("Authentication required.");
      error.statusCode = 401;
      throw error;
    }

    req.user = null;
    return;
  }

  try {
    const payload = jwt.verify(token, env.jwtSecret, { algorithms: ["HS256"] });
    const sessionId = payload.session_id ? Number(payload.session_id) : null;
    if (!sessionId) {
      const error = new Error("User session is no longer valid.");
      error.statusCode = 401;
      throw error;
    }

    const session = await authSessionRepository.findSessionById(sessionId);
    const deletionRetry = req.method === 'POST' && normalizeApiPath(req.originalUrl || req.url) === '/account/delete'
      && session?.status === 'revoked' && session?.revokeReason === 'account_deletion';
    if (
      !session ||
      (session.surface && session.surface !== "app") ||
      (session.status !== "active" && !deletionRetry) ||
      new Date(session.expiresAt).getTime() <= Date.now() ||
      (session.absoluteExpiresAt && new Date(session.absoluteExpiresAt).getTime() <= Date.now()) ||
      (session.inactivityExpiresAt && new Date(session.inactivityExpiresAt).getTime() <= Date.now())
    ) {
      const error = new Error("User session is no longer valid.");
      error.statusCode = 401;
      throw error;
    }

    const user = await userRepository.findUserById(payload.sub);

    if (!user || (user.deletionRequestedAt && !deletionRetry)) {
      const error = new Error("User session is no longer valid.");
      error.statusCode = 401;
      throw error;
    }
    if (user.platformAccessSuspendedAt) {
      const error = new Error("This account's access is suspended. Contact GetPrio support.");
      error.statusCode = 403;
      error.code = "ACCOUNT_ACCESS_SUSPENDED";
      throw error;
    }
    assertSandboxTestAccountRequest(user, req);
    if (isDeveloperOnlyIdentity(user)) {
      const error = new Error("This account is only available in the Developer Portal.");
      error.statusCode = 403;
      error.code = "DEVELOPER_PORTAL_ONLY";
      throw error;
    }

    if (userRequiresPrivilegedMfa(user) && !isPrivilegedMfaRecoveryRoute(req)) {
      if (!user.mfaEnabled) {
        const error = new Error("Set up multi-factor authentication before accessing this account.");
        error.statusCode = 403;
        error.code = "MFA_ENROLLMENT_REQUIRED";
        throw error;
      }
      if (!session.mfaVerifiedAt) {
        const error = new Error("Confirm your multi-factor authentication before accessing this account.");
        error.statusCode = 403;
        error.code = "MFA_VERIFICATION_REQUIRED";
        throw error;
      }
    }

    req.user = user;
    req.auth = {
      sessionId: String(session._id),
      transport: getAccessCookie(parseCookies(req.headers.cookie), env.authCookieSecure) ? "cookie" : "bearer",
      session
    };
    if (touchSession && !deletionRetry && typeof authSessionRepository.touchSession === "function") {
      await authSessionRepository.touchSession(session._id, {
        inactivityMinutes: env.sessionInactivityMinutes
      });
    }
  } catch (error) {
    error.statusCode ||= 401;
    throw error;
  }
}

async function authenticate(req, res, next) {
  try {
    await loadAuthenticatedUser(req, true);
    next();
  } catch (error) {
    next(error);
  }
}

async function maybeAuthenticate(req, res, next) {
  try {
    await loadAuthenticatedUser(req, false);
    next();
  } catch (error) {
    next(error);
  }
}

function userHasTenantAccess(user, tenantId) {
  return (user.tenantMemberships || []).some(
    (membership) => String(membership.tenantId) === String(tenantId) && membership.isActive !== false
  );
}

function getTenantRole(user, tenantId) {
  return permissions.getTenantRole(user, tenantId);
}

function userIsTenantOwner(user, tenantId) {
  return permissions.getTenantRole(user, tenantId) === "owner";
}

function assertTenantOwner(user, tenantId) {
  if (permissions.getTenantRole(user, tenantId) === "owner") {
    return;
  }

  const error = new Error("You do not have permission to perform that action.");
  error.statusCode = 403;
  throw error;
}

function assertTenantPermission(user, tenantId, permission) {
  permissions.assertPermission(user, permission, { tenantId });
}

function userIsPlatformAdmin(user) {
  return permissions.userHasPermission(user, "platform.tenants.read");
}

function requirePlatformAdmin(req, _res, next) {
  try {
    permissions.assertPermission(req.user, "platform.tenants.read");
    next();
  } catch (error) {
    next(error);
  }
}

function requirePlatformPermission(permission) {
  return function platformPermissionMiddleware(req, _res, next) {
    try {
      permissions.assertPermission(req.user, permission);
      next();
    } catch (error) {
      next(error);
    }
  };
}

module.exports = {
  authenticate,
  revalidateAuthenticatedUser: req => loadAuthenticatedUser(req, true, {touchSession:false}),
  maybeAuthenticate,
  userHasTenantAccess,
  getTenantRole,
  userIsTenantOwner,
  assertTenantOwner,
  assertTenantPermission,
  userIsPlatformAdmin,
  requirePlatformAdmin,
  requirePlatformPermission
};

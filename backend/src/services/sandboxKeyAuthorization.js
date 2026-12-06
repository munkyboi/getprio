"use strict";

// This primitive is intentionally not exposed as a route. The caller must
// authenticate a private control-plane request before invoking it.
const LOOKUP = `SELECT k.id, k.developer_project_id, k.created_by_user_id,
       k.scopes, k.profile_slugs
  FROM developer_api_keys k
  JOIN developer_projects p ON p.id = k.developer_project_id
  JOIN developer_accounts a ON a.id = p.developer_account_id
  WHERE k.secret_hash = $1 AND k.environment = 'sandbox'
    AND k.status = 'active' AND p.status = 'active' AND a.status = 'active'
  LIMIT 2`;

function safeIdentifier(value) {
  return (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}
function stringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function createSandboxKeyAuthorization({ query }) {
  if (typeof query !== "function") throw new TypeError("A read-only query function is required.");
  return async function authorizeSandboxKeyHash(hash) {
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return null;
    let result;
    try {
      result = await query(LOOKUP, [hash]);
    } catch {
      // Database errors can contain query parameters. Never expose them.
      throw new Error("Sandbox authorization is unavailable.");
    }
    if (!result || !Array.isArray(result.rows) || result.rows.length > 1) {
      throw new Error("Sandbox authorization is unavailable.");
    }
    if (result.rows.length === 0) return null;
    const key = result.rows[0];
    if (!key || !safeIdentifier(key.id) || !safeIdentifier(key.developer_project_id) ||
        !safeIdentifier(key.created_by_user_id) || !stringArray(key.scopes) ||
        !(key.profile_slugs === null || stringArray(key.profile_slugs))) {
      throw new Error("Sandbox authorization is unavailable.");
    }
    const profileSlugs = key.profile_slugs || [];
    return {
      id: String(key.id),
      projectId: String(key.developer_project_id),
      createdByUserId: String(key.created_by_user_id),
      environment: "sandbox",
      scopes: [...key.scopes],
      profileAccess: profileSlugs.length ? "selected" : "all",
      profileSlugs: [...profileSlugs]
    };
  };
}

module.exports = { createSandboxKeyAuthorization };

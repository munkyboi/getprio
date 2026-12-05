"use strict";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BIGINT = 9223372036854775807n;

// This table is an identity projection, never an authorization source.
// Call only after a fresh authoritative sandbox key check has succeeded.
function createSandboxIdentityProjection({ query }) {
  if (typeof query !== "function") throw new TypeError("A sandbox database query is required.");
  return async function project(identity) {
    if (!identity || identity.environment !== "sandbox" || typeof identity.id !== "string" || !UUID.test(identity.id) ||
        typeof identity.projectId !== "string" || !UUID.test(identity.projectId) ||
        typeof identity.createdByUserId !== "string" || !/^[1-9][0-9]{0,18}$/.test(identity.createdByUserId) ||
        BigInt(identity.createdByUserId) > MAX_BIGINT) throw new Error("Sandbox identity projection failed.");
    let result;
    try {
      result = await query(`INSERT INTO sandbox_authorization_projection (key_id, project_id, actor_user_id)
        VALUES ($1, $2, $3)
        ON CONFLICT (key_id) DO UPDATE SET last_seen_at = NOW()
        WHERE sandbox_authorization_projection.project_id = EXCLUDED.project_id
          AND sandbox_authorization_projection.actor_user_id = EXCLUDED.actor_user_id
        RETURNING key_id`, [identity.id, identity.projectId, identity.createdByUserId]);
    } catch {
      throw new Error("Sandbox identity projection failed.");
    }
    if (!result || !Array.isArray(result.rows) || result.rows.length !== 1 || String(result.rows[0].key_id).toLowerCase() !== identity.id.toLowerCase()) {
      throw new Error("Sandbox identity projection failed.");
    }
  };
}
module.exports = { createSandboxIdentityProjection };

"use strict";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BIGINT = 9223372036854775807n;

// This table is an identity projection, never an authorization source.
// Call only after a fresh authoritative sandbox key check has succeeded.
function createSandboxIdentityProjection({ connect }) {
  if (typeof connect !== "function") throw new TypeError("A sandbox database connection is required.");
  return async function project(identity) {
    if (!identity || identity.environment !== "sandbox" || typeof identity.id !== "string" || !UUID.test(identity.id) ||
        typeof identity.projectId !== "string" || !UUID.test(identity.projectId) ||
        typeof identity.createdByUserId !== "string" || !/^[1-9][0-9]{0,18}$/.test(identity.createdByUserId) ||
        BigInt(identity.createdByUserId) > MAX_BIGINT) throw new Error("Sandbox identity projection failed.");
    let client;
    let started = false;
    let beginAttempted = false;
    let committing = false;
    let discard = false;
    let failure = false;
    try {
      client = await connect();
      if (!client || typeof client.query !== "function" || typeof client.release !== "function") throw new Error("invalid client");
      beginAttempted = true;
      await client.query("BEGIN");
      started = true;
      await client.query(`INSERT INTO sandbox_project_identity (project_id) VALUES ($1)
        ON CONFLICT (project_id) DO NOTHING`, [identity.projectId]);
      await client.query(`INSERT INTO sandbox_actor_identity (actor_user_id) VALUES ($1)
        ON CONFLICT (actor_user_id) DO NOTHING`, [identity.createdByUserId]);
      const result = await client.query(`INSERT INTO sandbox_authorization_projection (key_id, project_id, actor_user_id)
        VALUES ($1, $2, $3)
        ON CONFLICT (key_id) DO UPDATE SET last_seen_at = NOW()
        WHERE sandbox_authorization_projection.project_id = EXCLUDED.project_id
          AND sandbox_authorization_projection.actor_user_id = EXCLUDED.actor_user_id
        RETURNING key_id`, [identity.id, identity.projectId, identity.createdByUserId]);
      if (!result || !Array.isArray(result.rows) || result.rows.length !== 1 || String(result.rows[0].key_id).toLowerCase() !== identity.id.toLowerCase()) throw new Error("mapping conflict");
      committing = true;
      await client.query("COMMIT");
      committing = false;
      started = false;
    } catch {
      if (committing || (beginAttempted && !started)) discard = true; // Transaction outcome may be unknown.
      if (started) { try { await client.query("ROLLBACK"); } catch { discard = true; } }
      failure = true;
    } finally {
      if (client && typeof client.release === "function") {
        try { client.release(discard ? new Error("Discard uncertain sandbox connection.") : undefined); } catch { failure = true; }
      }
    }
    if (failure) throw new Error("Sandbox identity projection failed.");
  };
}
module.exports = { createSandboxIdentityProjection };

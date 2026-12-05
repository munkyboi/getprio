"use strict";

// Unmounted, read-only identity lookup. Caller must authenticate and bound access;
// this does not verify passwords, create sessions or establish a trust boundary.
const IDENTIFIER = /^(?:sb_[a-z0-9]{8}|sb-[a-z0-9]{8}@test\.getprio\.invalid|test-[a-z0-9-]+@sandbox\.invalid)$/;
const SQL = `SELECT ta.developer_project_id::text AS project_id, ta.user_id::text AS user_id,
       u.is_sandbox_test_account, u.sandbox_test_account_expires_at > pg_catalog.statement_timestamp() AS unexpired,
       p.status = 'active' AS project_active, a.status = 'active' AS developer_active
  FROM public.developer_project_test_accounts ta JOIN public.users u ON u.id = ta.user_id
  LEFT JOIN public.developer_projects p ON p.id = ta.developer_project_id
  LEFT JOIN public.developer_accounts a ON a.id = p.developer_account_id
 WHERE ta.status = 'active' AND (pg_catalog.lower(u.email) = $1 OR pg_catalog.lower(u.username) = $1)
 LIMIT 2`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = /^[1-9][0-9]*$/;
function createSandboxAccountAuthority({ query } = {}) {
  if (typeof query !== "function") throw new TypeError("Account authority query required.");
  return async function resolve(identifier) {
    if (typeof identifier !== "string") return null;
    const normalized = identifier.trim().toLowerCase();
    if (normalized.length > 254 || !IDENTIFIER.test(normalized)) return null;
    try {
      const result = await query(SQL, [normalized]);
      if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) return null;
      const row = result.rows[0];
      if (!row || row.is_sandbox_test_account !== true || row.unexpired !== true ||
          row.project_active !== true || row.developer_active !== true ||
          typeof row.project_id !== "string" || !uuid.test(row.project_id) ||
          typeof row.user_id !== "string" || !id.test(row.user_id)) return null;
      return Object.freeze({ projectId: row.project_id, userId: row.user_id });
    } catch {
      throw new Error("Sandbox account authority unavailable.");
    }
  };
}
module.exports = { createSandboxAccountAuthority };

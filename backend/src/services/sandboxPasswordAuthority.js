"use strict";
// Unmounted, read-only credential check. Never return password hashes. The
// caller must provide a dedicated restricted primary query, authenticated
// socket, per-identifier rate limits and lockout/session compatibility.
const bcrypt = require('bcryptjs');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^(?:sb_[a-z0-9]{8}|sb-[a-z0-9]{8}@test\.getprio\.invalid|test-[a-z0-9-]+@sandbox\.invalid)$/;
const SQL = `SELECT ta.developer_project_id::text AS project_id, ta.user_id::text AS user_id, u.password_hash,
  u.is_sandbox_test_account, u.sandbox_test_account_expires_at > pg_catalog.statement_timestamp() AS unexpired,
  (u.account_locked_until IS NULL OR u.account_locked_until <= pg_catalog.statement_timestamp()) AS unlocked,
  p.status = 'active' AS project_active, a.status = 'active' AS developer_active
 FROM public.developer_project_test_accounts ta JOIN public.users u ON u.id=ta.user_id
 LEFT JOIN public.developer_projects p ON p.id=ta.developer_project_id
 LEFT JOIN public.developer_accounts a ON a.id=p.developer_account_id
 WHERE ta.status='active' AND ta.developer_project_id=$1::uuid
 AND (pg_catalog.lower(u.email)=$2 OR pg_catalog.lower(u.username)=$2) LIMIT 2`;
function eligible(row, projectId) {
  return row && row.project_id === projectId && typeof row.user_id === 'string' && /^[1-9]\d*$/.test(row.user_id) &&
    row.is_sandbox_test_account === true && row.unexpired === true && row.unlocked === true &&
    row.project_active === true && row.developer_active === true && typeof row.password_hash === 'string' &&
    /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(row.password_hash) &&
    Number(row.password_hash.slice(4, 6)) >= 4 && Number(row.password_hash.slice(4, 6)) <= 12;
}
function createSandboxPasswordAuthority({ query, compare = bcrypt.compare, timeoutMs = 3000 } = {}) {
  if (typeof query !== 'function' || typeof compare !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new TypeError('Invalid sandbox password authority.');
  let inFlight = false; let dummyHash;
  return async function authenticate({ projectId, identifier, password } = {}) {
    if (typeof projectId !== 'string' || !UUID.test(projectId) || typeof identifier !== 'string' ||
        typeof password !== 'string' || !password || Buffer.byteLength(password, 'utf8') > 72) return null;
    projectId = projectId.toLowerCase(); identifier = identifier.trim().toLowerCase();
    if (!IDENTIFIER.test(identifier)) return null;
    if (inFlight) throw new Error('Sandbox authentication unavailable.');
    inFlight = true;
    const work = (async () => {
      try {
        const first = await query(SQL, [projectId, identifier]);
        if (!first || !Array.isArray(first.rows)) throw new Error('Invalid account response.');
        const row = first.rows.length === 1 && eligible(first.rows[0], projectId) ? first.rows[0] : null;
        if (!row && !dummyHash) dummyHash = await bcrypt.hash('public-timing-placeholder', 10);
        const matched = await compare(password, row ? row.password_hash : dummyHash);
        if (!row || matched !== true) return null;
        // A reset or revocation committed while bcrypt ran must fail closed.
        const second = await query(SQL, [projectId, identifier]);
        if (!second || !Array.isArray(second.rows) || second.rows.length !== 1 || !eligible(second.rows[0], projectId) ||
            second.rows[0].user_id !== row.user_id || second.rows[0].password_hash !== row.password_hash) return null;
        return Object.freeze({ projectId, userId: row.user_id });
      } catch { throw new Error('Sandbox authentication unavailable.'); }
      finally { inFlight = false; }
    })();
    let timer;
    try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Sandbox authentication unavailable.')), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  };
}
module.exports = { createSandboxPasswordAuthority };

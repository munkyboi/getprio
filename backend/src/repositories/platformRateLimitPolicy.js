const db = require("../config/db");

const STATE_SQL = `SELECT revision, override_limit, expires_at, change_reason, updated_at
  FROM platform_api_rate_limit_policy WHERE singleton = TRUE`;

async function read(options = {}) {
  const client = options.client || db.pool;
  const result = await client.query(`${STATE_SQL}${options.lock ? " FOR UPDATE" : ""}`);
  return result.rows[0] || null;
}

async function write({ limit, durationMinutes, reason, actorId }, client) {
  const result = await client.query(
    `UPDATE platform_api_rate_limit_policy
        SET revision = revision + 1, override_limit = $1,
            expires_at = CASE WHEN $1::integer IS NULL THEN NULL ELSE NOW() + ($2::integer * INTERVAL '1 minute') END,
            change_reason = $3, updated_by = $4, updated_at = NOW()
      WHERE singleton = TRUE
      RETURNING revision, override_limit, expires_at, change_reason, updated_at`,
    [limit, durationMinutes, reason, actorId]
  );
  return result.rows[0];
}

module.exports = { read, write };

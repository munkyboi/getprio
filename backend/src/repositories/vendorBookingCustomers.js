const db = require("../config/db");

const TENANT_CONTACTS = `
  SELECT 'booking' AS source, id, customer_user_id AS user_id, customer_name AS name,
         customer_email AS email, customer_phone AS phone, created_at
    FROM bookings WHERE tenant_id = $1
  UNION ALL
  SELECT 'ticket', id, user_id, customer_name, customer_email, customer_phone, created_at
    FROM tickets WHERE tenant_id = $1 AND developer_environment IS DISTINCT FROM 'sandbox'
`;

const ACTIVE_CONTACT = `(contacts.user_id IS NULL OR EXISTS (
  SELECT 1 FROM users WHERE id = contacts.user_id AND deletion_requested_at IS NULL
    AND platform_access_suspended_at IS NULL
))`;

const EMAIL_PROJECTION = `CASE WHEN contacts.user_id IS NULL OR EXISTS (
  SELECT 1 FROM users WHERE id = contacts.user_id AND email_verified
    AND lower(email) = lower(trim(contacts.email))
) THEN contacts.email END AS email`;

function mapContact(row) {
  return {
    source: row.source,
    id: String(row.id),
    userId: row.user_id == null ? null : String(row.user_id),
    name: row.name,
    email: row.email || "",
    phone: row.phone || ""
  };
}

async function search(tenantId, query) {
  const result = await db.pool.query(`
    WITH contacts AS (${TENANT_CONTACTS}), matching AS (
      SELECT source, id, user_id, name, ${EMAIL_PROJECTION}, phone, created_at, CASE
        WHEN user_id IS NOT NULL THEN 'user:' || user_id
        WHEN NULLIF(TRIM(email), '') IS NOT NULL THEN 'email:' || LOWER(TRIM(email))
        WHEN NULLIF(TRIM(phone), '') IS NOT NULL THEN 'phone:' || TRIM(phone)
        ELSE source || ':' || id
      END AS identity
      FROM contacts WHERE strpos(lower(name), lower($2)) > 0 AND ${ACTIVE_CONTACT}
    ), recent AS (
      SELECT DISTINCT ON (identity) source, id, user_id, name, email, phone, created_at
      FROM matching ORDER BY identity, created_at DESC, source, id DESC
    )
    SELECT * FROM recent ORDER BY created_at DESC, source, id DESC LIMIT 10
  `, [tenantId, query]);
  return result.rows.map(mapContact);
}

async function find(tenantId, { source, id }, client) {
  const result = await client.query(`
    WITH contacts AS (${TENANT_CONTACTS})
    SELECT source, id, user_id, name, ${EMAIL_PROJECTION}, phone FROM contacts
    WHERE source = $2 AND id = $3 AND ${ACTIVE_CONTACT}
  `, [tenantId, source, id]);
  return result.rows[0] ? mapContact(result.rows[0]) : null;
}

async function hasCurrentVerifiedEmail(id, email, client = db.pool) {
  const result = await client.query(`
    SELECT 1 FROM users WHERE id = $1 AND email_verified AND lower(email) = $2
      AND deletion_requested_at IS NULL AND platform_access_suspended_at IS NULL
  `, [id, email]);
  return result.rows.length > 0;
}

module.exports = { search, find, hasCurrentVerifiedEmail };

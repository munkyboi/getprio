"use strict";
// Synthetic clusters only. This module is not a production provisioning tool.
const fs = require("node:fs"); const path = require("node:path"); const os = require("node:os");
const { Client } = require("pg");
const { orderedMigrationFiles } = require("./helpers/migration-order.cjs");
const BASE = path.resolve(__dirname, "../.sandbox-provision-fixtures");
const REPO = path.resolve(__dirname, "..");
const SOCKET_BASE = path.join(fs.realpathSync("/tmp"), `gps-fixtures-${process.getuid?.()}`);
const OWNER = "fixture_sandbox_owner", RUNTIME = "fixture_sandbox_runtime", DATABASE = "fixture_sandbox";
function privateDir(dir) {
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) !== 0) throw new Error();
}
function fixturePaths(fixture, socket, port) {
  if (typeof process.getuid !== "function" || process.getuid() === 0 || !Number.isSafeInteger(port) || port < 1024 || port > 65535 ||
      typeof fixture !== "string" || path.dirname(path.resolve(fixture)) !== BASE || !/^fixture-[a-zA-Z0-9]+$/.test(path.basename(fixture)) ||
      typeof socket !== "string" || path.dirname(path.resolve(socket)) !== SOCKET_BASE || !/^s-[a-zA-Z0-9]+$/.test(path.basename(socket))) throw new Error();
  const data = path.join(fixture, "data");
  for (const dir of [BASE, fixture, data, SOCKET_BASE, socket]) privateDir(dir);
  if (fs.realpathSync(fixture) !== path.resolve(fixture)) throw new Error();
  const sentinelPath = path.join(fixture, ".owned-sandbox-cluster"); const sentinel = fs.lstatSync(sentinelPath);
  if (!sentinel.isFile() || sentinel.isSymbolicLink() || sentinel.uid !== process.getuid() || sentinel.nlink !== 1 ||
      (sentinel.mode & 0o077) !== 0 || fs.readFileSync(sentinelPath, "utf8") !== "owned-synthetic-postgres-v1") throw new Error();
  return { data: fs.realpathSync(data), socket: fs.realpathSync(socket) };
}
async function identify(client, expectedData, expectedDatabase, cluster) {
  const result = await client.query(`SELECT current_database() AS database, current_setting('data_directory') AS data_directory,
    inet_server_addr() IS NULL AS unix_socket, (pg_control_system()).system_identifier::text AS cluster_id`);
  if (!result || result.rows.length !== 1) throw new Error();
  const row = result.rows[0];
  if (row.database !== expectedDatabase || row.unix_socket !== true || fs.realpathSync(row.data_directory) !== expectedData ||
      typeof row.cluster_id !== "string" || !/^[1-9][0-9]*$/.test(row.cluster_id) || (cluster && row.cluster_id !== cluster)) throw new Error();
  return row.cluster_id;
}
async function provisionFixture({ fixture, socket, port } = {}) {
  let admin; let target; let marker;
  try {
    const paths = fixturePaths(fixture, socket, port); const data = paths.data; socket = paths.socket;
    // Resolve all SQL before any DDL and never accept caller-provided SQL or URLs.
    const files = [path.join(REPO, "database/init.sql"), ...orderedMigrationFiles(path.join(REPO, "database/migrations")),
      path.join(REPO, "database/sandbox/identity-projection.sql"), path.join(REPO, "database/sandbox/empty-fk-bootstrap.sql")];
    const sql = files.map((file) => fs.readFileSync(file, "utf8"));
    const user = os.userInfo().username;
    admin = new Client({ host: socket, port, database: "postgres", user, ssl: false, options: "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=30000", connectionTimeoutMillis: 3000, query_timeout: 31000 });
    await admin.connect();
    const cluster = await identify(admin, data, "postgres");
    const known = await admin.query("SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY datname");
    if (known.rows.length !== 1 || known.rows[0].datname !== "fixture_production") throw new Error();
    const existing = await admin.query("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ANY($1::text[])) AS roles, EXISTS (SELECT 1 FROM pg_database WHERE datname = $2) AS database", [[OWNER, RUNTIME], DATABASE]);
    if (existing.rows.length !== 1 || existing.rows[0].roles !== false || existing.rows[0].database !== false) throw new Error();
    const markerPath = path.join(fixture, ".sandbox-provision-pending");
    marker = fs.openSync(markerPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(marker, "Synthetic sandbox provisioning requires review.\n"); fs.fsyncSync(marker); fs.closeSync(marker); marker = undefined;
    const directory = fs.openSync(fixture, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    await admin.query(`CREATE ROLE ${OWNER} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    await admin.query(`CREATE ROLE ${RUNTIME} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
    await admin.query(`REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT ON DATABASE ${DATABASE} TO ${RUNTIME}`);
    target = new Client({ host: socket, port, database: DATABASE, user, ssl: false, options: "-c statement_timeout=30000 -c idle_in_transaction_session_timeout=30000", connectionTimeoutMillis: 3000, query_timeout: 31000 });
    await target.connect(); await identify(target, data, DATABASE, cluster);
    await target.query(`SET ROLE ${OWNER}`);
    for (let i = 0; i < sql.length; i++) {
      if (i === sql.length - 2) await target.query("SET getprio.sandbox_identity_projection = 'enabled'");
      await target.query(sql[i]);
      if (i > 0 && i < sql.length - 2) await target.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [path.basename(files[i])]);
    }
    await target.query("RESET ROLE");
    await target.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO ${RUNTIME};
      GRANT SELECT, INSERT, UPDATE ON developer_api_profiles, developer_api_queues, developer_api_tickets, developer_api_operations,
        developer_sandbox_daily_allowances, security_rate_limit_buckets TO ${RUNTIME};
      GRANT SELECT, INSERT ON developer_api_ticket_events TO ${RUNTIME};
      GRANT USAGE ON SEQUENCE developer_api_ticket_events_id_seq TO ${RUNTIME};
      GRANT SELECT ON developer_project_rate_limits TO ${RUNTIME};
      GRANT SELECT (id, email, is_sandbox_test_account, sandbox_test_account_expires_at) ON users TO ${RUNTIME};
      GRANT SELECT (user_id, developer_project_id, status) ON developer_project_test_accounts TO ${RUNTIME};
      GRANT SELECT, INSERT ON sandbox_project_identity, sandbox_actor_identity, sandbox_authorization_projection TO ${RUNTIME};
      GRANT UPDATE (last_seen_at) ON sandbox_authorization_projection TO ${RUNTIME};
      GRANT EXECUTE ON FUNCTION pg_control_system() TO ${RUNTIME};`);
    // Marker deliberately remains until independent verification/reconciliation.
    return { cluster, database: DATABASE, owner: OWNER, runtime: RUNTIME, pendingReview: true };
  } catch {
    throw new Error("Sandbox provisioning fixture failed; retain fixture for review.");
  } finally {
    if (marker !== undefined) { try { fs.closeSync(marker); } catch {} }
    if (target) { try { await target.end(); } catch {} }
    if (admin) { try { await admin.end(); } catch {} }
  }
}
module.exports = { provisionFixture, BASE, SOCKET_BASE };

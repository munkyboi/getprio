"use strict";
const assert = require("node:assert/strict"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const { spawnSync } = require("node:child_process"); const { Client } = require("pg"); const { BASE, SOCKET_BASE } = require("../../sandbox-db-provision-fixture.cjs");
const bin = process.env.GETPRIO_FIXTURE_PG_BIN || "/opt/homebrew/opt/postgresql@18/bin";
const available = ["initdb", "pg_ctl", "psql", "postgres"].every(name => fs.existsSync(path.join(bin, name))) && process.getuid?.() !== 0;
function run(name, args) { return spawnSync(path.join(bin, name), args, { encoding: "utf8", timeout: 120000, env: { PATH: process.env.PATH, HOME: os.homedir(), LC_ALL: "C" } }); }
async function createFixture(t) {
  if (!fs.existsSync(BASE)) fs.mkdirSync(BASE, { mode: 0o700 });
  const baseStat = fs.lstatSync(BASE); assert.equal(baseStat.uid, process.getuid()); assert.equal(baseStat.mode & 0o077, 0);
  const fixture = fs.mkdtempSync(path.join(BASE, "fixture-")); const data = path.join(fixture, "data");
  fs.writeFileSync(path.join(fixture, ".owned-sandbox-cluster"), "owned-synthetic-postgres-v1", { mode: 0o600 });
  if (!fs.existsSync(SOCKET_BASE)) fs.mkdirSync(SOCKET_BASE, { mode: 0o700 });
  const socket = fs.mkdtempSync(path.join(SOCKET_BASE, "s-"));
  const port = 55432, user = os.userInfo().username; let clusterId;
  t.diagnostic(`Owned fixture: ${fixture}; socket: ${socket}`);
  assert.equal(run("initdb", ["-D", data, "-A", "trust", "--no-instructions"]).status, 0);
  t.after(() => {
    const status = run("pg_ctl", ["-D", data, "status"]);
    if (status.status === 3) return; // Owned cluster is already stopped.
    assert.equal(status.status, 0, "Fixture status uncertain; retained without stopping.");
    const check = run("psql", ["-X", "-q", "-A", "-t", "-h", socket, "-p", String(port), "-U", user, "-d", "postgres", "-c", "SELECT current_setting('data_directory') || '|' || (pg_control_system()).system_identifier::text"]);
    assert.equal(check.status, 0, "Fixture identity unavailable; retained without stopping.");
    const [actualData, actualCluster] = check.stdout.trim().split("|");
    assert.ok(clusterId && actualCluster === clusterId && fs.realpathSync(actualData) === fs.realpathSync(data), "Fixture identity mismatch; retained without stopping.");
    const stopped = run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]); assert.equal(stopped.status, 0, stopped.stderr);
    // Retain the owned fixture and pending marker for independent review.
  });
  const boot = run("pg_ctl", ["-D", data, "-l", path.join(fixture, "log"), "-o", `-c listen_addresses='' -c unix_socket_directories='${socket}' -p ${port}`, "-w", "start"]); assert.equal(boot.status, 0, boot.stderr);
  const admin = new Client({ host: socket, port, database: "postgres", user, ssl: false }); await admin.connect();
  const identify = async () => {
      const result = await admin.query("SELECT current_database() AS database, current_setting('data_directory') AS data_directory, inet_server_addr() IS NULL AS unix_socket, (pg_control_system()).system_identifier::text AS cluster_id");
      assert.equal(result.rows.length, 1); const value = result.rows[0];
      assert.equal(value.database, "postgres"); assert.equal(value.unix_socket, true);
      assert.equal(fs.realpathSync(value.data_directory), fs.realpathSync(data));
      assert.match(value.cluster_id, /^[1-9][0-9]*$/);
      if (clusterId) assert.equal(value.cluster_id, clusterId); else clusterId = value.cluster_id;
    };
  try {
    await identify();
    await admin.query("CREATE DATABASE fixture_production");
    await identify();
    await admin.query("REVOKE CONNECT ON DATABASE fixture_production FROM PUBLIC");
    return { fixture, socket, port, user, admin, identify };
  } catch (error) {
    await admin.end();
    throw error;
  }
}
module.exports = { available, createFixture };

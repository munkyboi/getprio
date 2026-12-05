"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "../..");
const env = { PATH: process.env.PATH, HOME: os.homedir(), LC_ALL: "C" };
const tools = ["initdb", "pg_ctl", "psql"].map((name) => spawnSync("which", [name], { env, encoding: "utf8" }).stdout?.trim());
const available = tools.every(Boolean) && (typeof process.getuid !== "function" || process.getuid() !== 0);
const [initdb, pgctl, psql] = tools;
const seed = `
CREATE TABLE users(id bigint PRIMARY KEY);
CREATE TABLE developer_projects(id uuid PRIMARY KEY);
CREATE TABLE developer_api_keys(id uuid PRIMARY KEY);
CREATE TABLE developer_api_profiles(developer_project_id uuid REFERENCES developer_projects(id) ON DELETE CASCADE, created_by_user_id bigint REFERENCES users(id) ON DELETE RESTRICT);
CREATE TABLE developer_api_tickets(developer_project_id uuid REFERENCES developer_projects(id) ON DELETE RESTRICT);
CREATE TABLE developer_api_ticket_events(developer_project_id uuid REFERENCES developer_projects(id) ON DELETE RESTRICT);
CREATE TABLE developer_api_operations(developer_project_id uuid REFERENCES developer_projects(id) ON DELETE RESTRICT, developer_api_key_id uuid REFERENCES developer_api_keys(id) ON DELETE RESTRICT);
CREATE TABLE developer_sandbox_daily_allowances(developer_project_id uuid REFERENCES developer_projects(id) ON DELETE CASCADE);
CREATE TABLE developer_webhook_registrations(developer_project_id uuid REFERENCES developer_projects(id) ON DELETE CASCADE, created_by_user_id bigint REFERENCES users(id) ON DELETE RESTRICT);
CREATE TABLE developer_project_rate_limits(developer_project_id uuid REFERENCES developer_projects(id) ON DELETE CASCADE, updated_by_user_id bigint REFERENCES users(id) ON DELETE RESTRICT);
INSERT INTO users VALUES (1);
INSERT INTO developer_projects VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
INSERT INTO developer_api_keys VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');`;
const project = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const key = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
function startOwnedCluster({ register, cleanup, start }) {
  register(cleanup);
  return start();
}
function cleanupOwnedCluster({ identify, expected, stop, remove }) {
  let actual;
  try { actual = identify(); } catch { return false; }
  if (actual !== expected) return false;
  stop();
  remove();
  return true;
}
test("cleanup is registered before an uncertain startup", () => {
  let cleanup;
  let actions = 0;
  assert.throws(() => startOwnedCluster({
    register: (handler) => { cleanup = handler; },
    cleanup: () => cleanupOwnedCluster({ expected: "owned", identify: () => "owned", stop: () => { actions++; }, remove: () => { actions++; } }),
    start: () => { throw new Error("startup result unavailable"); }
  }));
  cleanup();
  assert.equal(actions, 2);
});
test("cleanup never stops or removes a cluster with unknown identity", () => {
  let actions = 0;
  const options = { expected: "owned", stop: () => { actions++; }, remove: () => { actions++; } };
  assert.equal(cleanupOwnedCluster({ ...options, identify: () => { throw new Error("unavailable"); } }), false);
  assert.equal(cleanupOwnedCluster({ ...options, identify: () => "different" }), false);
  assert.equal(actions, 0);
  assert.equal(cleanupOwnedCluster({ ...options, identify: () => "owned" }), true);
  assert.equal(actions, 2);
});
const populated = {
  developer_api_profiles: `'${project}',1`, developer_api_tickets: `'${project}'`,
  developer_api_ticket_events: `'${project}'`, developer_api_operations: `'${project}','${key}'`,
  developer_sandbox_daily_allowances: `'${project}'`, developer_webhook_registrations: `'${project}',1`,
  developer_project_rate_limits: `'${project}',1`
};

test("empty sandbox bootstrap preserves data and refuses schema drift", { skip: !available, timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sbxfk-"));
  const data = path.join(dir, "data");
  const socket = path.join(dir, "sock");
  fs.mkdirSync(socket, { mode: 0o700 });
  const run = (program, args, opts = {}) => spawnSync(program, args, { env, encoding: "utf8", timeout: 30000, ...opts });
  const initialized = run(initdb, ["-D", data, "-A", "trust", "--no-instructions"]);
  assert.equal(initialized.status, 0, initialized.stderr);
  const sql = (db, text) => run(psql, ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-U", os.userInfo().username, "-d", db], { input: text });
  // Register before start: pg_ctl can time out after launching the daemon.
  // If identity is unknown, retain the fixture instead of touching another runtime.
  const cleanup = () => cleanupOwnedCluster({
    expected: fs.realpathSync(data),
    identify: () => {
      const check = sql("postgres", "SHOW data_directory;");
      if (check.status !== 0) throw new Error("identity unavailable");
      return fs.realpathSync(check.stdout.trim());
    },
    stop: () => {
      const stopped = run(pgctl, ["-D", data, "-m", "fast", "-w", "stop"]);
      assert.equal(stopped.status, 0, stopped.stderr);
    },
    remove: () => fs.rmSync(dir, { recursive: true, force: true })
  });
  const started = startOwnedCluster({ register: (handler) => t.after(handler), cleanup,
    start: () => run(pgctl, ["-D", data, "-l", path.join(dir, "log"), "-o", `-c listen_addresses='' -c unix_socket_directories='${socket}' -p 55432`, "-w", "start"]) });
  assert.equal(started.status, 0, started.stderr);
  const identity = sql("postgres", "SHOW data_directory;");
  assert.equal(identity.status, 0, identity.stderr);
  assert.equal(fs.realpathSync(identity.stdout.trim()), fs.realpathSync(data));
  let next = 0;
  const create = () => {
    const db = `fixture_${next++}`;
    assert.equal(sql("postgres", `CREATE DATABASE ${db};`).status, 0);
    const projection = fs.readFileSync(path.join(root, "database/sandbox/identity-projection.sql"), "utf8");
    const setup = sql(db, seed + "\nSET getprio.sandbox_identity_projection = 'enabled';\n" + projection);
    assert.equal(setup.status, 0, setup.stderr);
    return db;
  };
  const script = fs.readFileSync(path.join(root, "database/sandbox/empty-fk-bootstrap.sql"), "utf8");
  const apply = (db) => sql(db, "SET getprio.sandbox_identity_projection = 'enabled';\n" + script);
  const catalog = (db) => sql(db, `SELECT string_agg(c.conrelid::regclass::text || ':' || c.conname || ':' || pg_get_constraintdef(c.oid), E'\\n' ORDER BY c.oid) FROM pg_constraint c WHERE c.contype='f' AND c.connamespace='public'::regnamespace;`).stdout;
  await t.test("all seven populated tables refuse without altering rows or FKs", () => {
    for (const [table, values] of Object.entries(populated)) {
      const db = create();
      assert.equal(sql(db, `INSERT INTO ${table} VALUES (${values});`).status, 0);
      const before = catalog(db);
      assert.notEqual(apply(db).status, 0, table);
      assert.equal(catalog(db), before, table);
      assert.equal(sql(db, `SELECT count(*) FROM ${table};`).stdout.trim(), "1", table);
    }
  });
  await t.test("deferrable and extra foreign keys are rejected unchanged", () => {
    for (const drift of [
      "ALTER TABLE developer_api_profiles ALTER CONSTRAINT developer_api_profiles_developer_project_id_fkey DEFERRABLE INITIALLY DEFERRED;",
      "ALTER TABLE developer_api_profiles ADD CONSTRAINT extra_project_fk FOREIGN KEY (developer_project_id) REFERENCES developer_projects(id);",
      "ALTER TABLE developer_projects ADD COLUMN extra bigint DEFAULT 1; ALTER TABLE developer_projects ADD UNIQUE(id, extra); ALTER TABLE developer_api_profiles ADD COLUMN extra bigint DEFAULT 1; ALTER TABLE developer_api_profiles ADD CONSTRAINT extra_composite_fk FOREIGN KEY (developer_project_id, extra) REFERENCES developer_projects(id, extra);",
      "ALTER TABLE developer_api_profiles DROP CONSTRAINT developer_api_profiles_developer_project_id_fkey; ALTER TABLE developer_api_profiles ADD CONSTRAINT drift_update_fk FOREIGN KEY (developer_project_id) REFERENCES developer_projects(id) ON DELETE CASCADE ON UPDATE CASCADE;",
      "ALTER TABLE developer_projects ADD COLUMN alternate uuid UNIQUE; ALTER TABLE developer_api_profiles DROP CONSTRAINT developer_api_profiles_developer_project_id_fkey; ALTER TABLE developer_api_profiles ADD CONSTRAINT drift_target_fk FOREIGN KEY (developer_project_id) REFERENCES developer_projects(alternate) ON DELETE CASCADE;"
    ]) {
      const db = create();
      assert.equal(sql(db, drift).status, 0);
      const before = catalog(db);
      assert.notEqual(apply(db).status, 0);
      assert.equal(catalog(db), before);
    }
  });
  await t.test("empty bootstrap requires guard and enforces key/project association", () => {
    const db = create();
    assert.notEqual(sql(db, script).status, 0);
    const migrated = apply(db);
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.equal(sql(db, `INSERT INTO sandbox_project_identity VALUES ('${project}'),('cccccccc-cccc-cccc-cccc-cccccccccccc'); INSERT INTO sandbox_actor_identity VALUES (1); INSERT INTO sandbox_authorization_projection(key_id,project_id,actor_user_id) VALUES ('${key}','${project}',1); INSERT INTO developer_api_operations VALUES ('${project}','${key}');`).status, 0);
    assert.notEqual(sql(db, `INSERT INTO developer_api_operations VALUES ('cccccccc-cccc-cccc-cccc-cccccccccccc','${key}');`).status, 0);
    assert.equal(sql(db, "SELECT count(*) FROM developer_api_operations;").stdout.trim(), "1");
  });
});

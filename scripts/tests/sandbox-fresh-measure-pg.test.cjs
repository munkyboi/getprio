'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { measureFreshBaselines } = require('../sandbox-fresh-measure.cjs');

const prodSocket = process.env.FRESH_TEST_PRODUCTION_SOCKET;
const sandSocket = process.env.FRESH_TEST_SANDBOX_SOCKET;
const prodPort = Number(process.env.FRESH_TEST_PRODUCTION_PORT);
const sandPort = Number(process.env.FRESH_TEST_SANDBOX_PORT);
const fixtureRoot = process.env.FRESH_TEST_ROOT;
const token = process.env.FRESH_TEST_TOKEN;
const fingerprint = (a, b) => createHash('sha256').update(`${a}:${b}`).digest('hex');
const identity = async client => (await client.query(`SELECT (pg_control_system()).system_identifier::text AS cluster_id,
  d.oid::text AS database_id, r.oid::text AS role_id FROM pg_database d JOIN pg_roles r ON r.rolname=current_user
  WHERE d.datname=current_database()`)).rows[0];

async function verifyTarget(client, root, data, socket, port, marker) {
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root || !/^[a-f0-9]{32}$/.test(marker) ||
      path.dirname(data) !== root || path.dirname(socket) !== root || fs.realpathSync(data) !== data || fs.realpathSync(socket) !== socket) throw new Error('invalid fixture paths');
  for (const directory of [root, data, socket]) {
    const item = fs.lstatSync(directory);
    if (!item.isDirectory() || item.isSymbolicLink() || item.uid !== process.getuid() || (item.mode & 0o077) !== 0) throw new Error('invalid fixture owner');
  }
  if (fs.readFileSync(path.join(data, 'fresh-test-sentinel'), 'utf8') !== marker) throw new Error('invalid fixture sentinel');
  const result = await client.query(`SELECT current_setting('data_directory') AS data, current_setting('unix_socket_directories') AS socket,
    current_setting('listen_addresses') AS listen, current_setting('port') AS port, inet_server_addr() IS NULL AS unix,
    (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS admin`);
  const row = result.rows[0];
  if (result.rows.length !== 1 || row.data !== data || row.socket !== socket || row.listen !== '' || row.port !== String(port) || row.unix !== true || row.admin !== true) throw new Error('fixture server mismatch');
}

test('fresh measurements use distinct isolated PG clusters and reject mismatched authority',
  { skip: !prodSocket || !sandSocket || !prodPort || !sandPort || !fixtureRoot || !token }, async () => {
    assert.notEqual(prodSocket, sandSocket);
    const make = (host, port, user) => new Client({ host, port, user, database: 'postgres', connectionTimeoutMillis: 3000 });
    const adminProd = make(prodSocket, prodPort, process.env.USER);
    const adminSand = make(sandSocket, sandPort, process.env.USER);
    const clients = [adminProd, adminSand];
    try {
      await adminProd.connect(); await adminSand.connect();
      await verifyTarget(adminProd, fixtureRoot, path.join(fixtureRoot, 'prod-data'), prodSocket, prodPort, token);
      await verifyTarget(adminSand, fixtureRoot, path.join(fixtureRoot, 'sand-data'), sandSocket, sandPort, token);
      const beforeProd = await identity(adminProd); const beforeSand = await identity(adminSand);
      if (beforeProd.cluster_id === beforeSand.cluster_id) throw new Error('fixture clusters overlap');
      await adminProd.query('CREATE ROLE fresh_measure LOGIN; CREATE ROLE fresh_key LOGIN');
      await adminProd.query('GRANT EXECUTE ON FUNCTION pg_control_system() TO fresh_measure, fresh_key');
      await adminSand.query('CREATE ROLE fresh_runtime LOGIN; REVOKE CREATE ON DATABASE postgres FROM PUBLIC; GRANT CONNECT ON DATABASE postgres TO fresh_runtime; GRANT EXECUTE ON FUNCTION pg_control_system() TO fresh_runtime');
      const production = make(prodSocket, prodPort, 'fresh_measure');
      const sandbox = make(sandSocket, sandPort, 'fresh_runtime');
      const key = make(prodSocket, prodPort, 'fresh_key');
      clients.push(production, sandbox, key);
      for (const client of clients.slice(2)) await client.connect();
      const [p, s, k] = await Promise.all([production, sandbox, key].map(identity));
      assert.notEqual(p.cluster_id, s.cluster_id);
      const args = { production, sandbox, key, productionDatabaseFingerprint: fingerprint(p.cluster_id, p.database_id),
        productionRoleFingerprint: fingerprint(p.cluster_id, p.role_id),
        keyRoleFingerprint: fingerprint(k.cluster_id, k.role_id), release: 'a'.repeat(40) };
      const result = await measureFreshBaselines(args);
      assert.equal(JSON.parse(result.base).clusterId, s.cluster_id);
      assert.equal(JSON.parse(result.key).issuedAt, JSON.parse(result.base).issuedAt);
      await assert.rejects(measureFreshBaselines({ ...args, keyRoleFingerprint: fingerprint(k.cluster_id, '999999') }));
    } finally { await Promise.allSettled(clients.map(client => client.end())); }
  });

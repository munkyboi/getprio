'use strict';
const fs = require('node:fs');

// The fixed Unix socket is owned by the temporary root-only bridge. The caller
// must verify the sandbox cluster on this connection before issuing any DDL.
const SOCKET_DIRECTORY = '/run/getprio-sandbox-provision';
const SOCKET_PORT = 55432;

function verifyBridge() {
  const parent = fs.lstatSync('/run');
  const directory = fs.lstatSync(SOCKET_DIRECTORY);
  const socket = fs.lstatSync(`${SOCKET_DIRECTORY}/.s.PGSQL.${SOCKET_PORT}`);
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== 0 || (parent.mode & 0o022) ||
      !directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== 0 || (directory.mode & 0o777) !== 0o700 ||
      !socket.isSocket() || socket.isSymbolicLink() || socket.uid !== 0 || (socket.mode & 0o777) !== 0o700) {
    throw new Error('Sandbox database bridge unavailable');
  }
}

function createSandboxProvisionClient({ connectionString, Client, timeoutMs = 30000 }) {
  if (typeof connectionString !== 'string' || typeof Client !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new TypeError('Invalid sandbox database configuration');
  const parsed = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['127.0.0.1', '[::1]'].includes(parsed.hostname) ||
      parsed.port !== String(SOCKET_PORT) || !['/postgres', '/getprio_sandbox'].includes(parsed.pathname) ||
      !parsed.username || !parsed.password || parsed.search || parsed.hash) throw new TypeError('Invalid sandbox database configuration');
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!user || !password || user.includes('\0') || password.includes('\0')) throw new TypeError('Invalid sandbox database configuration');
  verifyBridge();
  return new Client({ host: SOCKET_DIRECTORY, port: SOCKET_PORT, user, password, database: parsed.pathname.slice(1),
    ssl: false, connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs + 1000, statement_timeout: timeoutMs,
    idle_in_transaction_session_timeout: timeoutMs,
    options: `-c statement_timeout=${timeoutMs} -c idle_in_transaction_session_timeout=${timeoutMs}` });
}
module.exports = { createSandboxProvisionClient, verifyBridge };

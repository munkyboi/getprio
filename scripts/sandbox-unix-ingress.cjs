'use strict';

// Run alongside the sandbox API inside its private network namespace. Nginx
// connects to the shared Unix socket; no host TCP listener is opened here.
const fs = require('node:fs');
const net = require('node:net');

const SOCKET = '/run/getprio-sandbox/ingress.sock';
const MAX_CONNECTIONS = 128;
// Developer queue streams send a heartbeat every 25 seconds.
const IDLE_TIMEOUT_MS = 120000;

function verifySocketDirectory(directory, uid) {
  const parent = fs.lstatSync(directory);
  if (!Number.isInteger(uid) || uid <= 0 || !parent.isDirectory() || parent.isSymbolicLink() ||
      parent.uid !== uid || (parent.mode & 0o022) !== 0) throw new Error('Unsafe socket directory');
}

function createIngress({ socketPath = SOCKET, connect = () => net.connect(5051, '127.0.0.1') } = {}) {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || socketPath.includes('\0')) throw new TypeError('Invalid socket path');
  let active = 0;
  const sockets = new Set();
  const server = net.createServer((client) => {
    if (active >= MAX_CONNECTIONS) { client.destroy(); return; }
    active += 1;
    let upstream;
    try { upstream = connect(); } catch { active -= 1; client.destroy(); return; }
    sockets.add(client); sockets.add(upstream);
    let finished = false;
    const close = () => {
      if (finished) return;
      finished = true; active -= 1;
      sockets.delete(client); sockets.delete(upstream);
      client.destroy(); upstream.destroy();
    };
    client.setTimeout(IDLE_TIMEOUT_MS, close); upstream.setTimeout(IDLE_TIMEOUT_MS, close);
    client.on('error', close); upstream.on('error', close);
    client.on('close', close); upstream.on('close', close);
    client.pipe(upstream); upstream.pipe(client);
  });
  return {
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
    }),
    close: () => new Promise((resolve, reject) => {
      for (const socket of sockets) socket.destroy();
      server.close((error) => error ? reject(error) : resolve());
    })
  };
}

async function main() {
  verifySocketDirectory('/run/getprio-sandbox', process.getuid());
  // The directory owner creates the socket; its group grants Nginx access.
  process.umask(0o007);
  // Never unlink a pre-existing entry: provisioning owns the socket directory.
  try { fs.lstatSync(SOCKET); throw new Error('Socket already exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const ingress = createIngress();
  await ingress.listen();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    ingress.close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
  });
}
if (require.main === module) main().catch(() => { console.error('Sandbox ingress could not start.'); process.exitCode = 1; });
module.exports = { createIngress, verifySocketDirectory };

'use strict';

// Temporary root-only bridge from a host-visible Unix socket to PostgreSQL in
// the sandbox network namespace. The operator must control its lifecycle.
const fs = require('node:fs');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { createIngress } = require('./sandbox-unix-ingress.cjs');
const DIRECTORY = '/run/getprio-sandbox-provision';
const SOCKET = `${DIRECTORY}/.s.PGSQL.55432`;

function verifyBoundary({ uid, directory, selfNamespace, initNamespace, dbNamespace }) {
  if (uid !== 0 || !directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== 0 ||
      (directory.mode & 0o777) !== 0o700 || !/^net:\[\d+\]$/.test(selfNamespace) ||
      selfNamespace === initNamespace || selfNamespace !== dbNamespace) throw new Error('Unsafe bridge boundary');
}

function listenerOwned(tcp, descriptors) {
  const inodes = tcp.trim().split('\n').slice(1).map(line => line.trim().split(/\s+/))
    .filter(fields => fields[1] === '0100007F:D888' && fields[3] === '0A').map(fields => fields[9]);
  return inodes.length === 1 && /^\d+$/.test(inodes[0]) && descriptors.includes(`socket:[${inodes[0]}]`);
}

function serviceSnapshot(unit = 'getprio-sandbox-db.service') {
  const output = execFileSync('/usr/bin/systemctl', ['show', unit,
    '--property=MainPID', '--property=InvocationID', '--property=ActiveState'], { encoding: 'utf8', timeout: 5000 });
  const values = Object.fromEntries(output.trim().split('\n').map(line => line.split('=')));
  if (!/^[1-9]\d*$/.test(values.MainPID || '') || !/^[a-f0-9]{32}$/.test(values.InvocationID || '') || values.ActiveState !== 'active') {
    throw new Error('Sandbox database unavailable');
  }
  const proc = `/proc/${values.MainPID}`;
  const stat = fs.readFileSync(`${proc}/stat`, 'utf8');
  const end = stat.lastIndexOf(')');
  const fields = stat.slice(end + 2).split(' ');
  if (end < 0 || !/^\d+$/.test(fields[19] || '')) throw new Error('Invalid database process');
  const descriptors = fs.readdirSync(`${proc}/fd`).map(fd => {
    try { return fs.readlinkSync(`${proc}/fd/${fd}`); }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  });
  if (!listenerOwned(fs.readFileSync(`${proc}/net/tcp`, 'utf8'), descriptors)) throw new Error('Database listener mismatch');
  return { pid: values.MainPID, invocation: values.InvocationID, start: fields[19], namespace: fs.readlinkSync(`${proc}/ns/net`) };
}

async function main() {
  const parent = fs.lstatSync('/run');
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== 0 || (parent.mode & 0o022)) throw new Error('Unsafe runtime parent');
  const db = serviceSnapshot();
  verifyBoundary({ uid: process.getuid(), directory: fs.lstatSync(DIRECTORY),
    selfNamespace: fs.readlinkSync('/proc/self/ns/net'), initNamespace: fs.readlinkSync('/proc/1/ns/net'),
    dbNamespace: db.namespace });
  try { fs.lstatSync(SOCKET); throw new Error('Bridge socket already exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  process.umask(0o077);
  const bridge = createIngress({ socketPath: SOCKET, connect: () => {
    if (JSON.stringify(serviceSnapshot()) !== JSON.stringify(db)) throw new Error('Database service changed');
    return net.connect(55432, '127.0.0.1');
  } });
  await bridge.listen();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    bridge.close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
  });
}
if (require.main === module) main().catch(() => { console.error('Sandbox database bridge could not start.'); process.exitCode = 1; });
module.exports = { verifyBoundary, listenerOwned, serviceSnapshot };

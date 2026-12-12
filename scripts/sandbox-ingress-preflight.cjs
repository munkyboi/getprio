'use strict';

// Read-only verification of the Nginx-to-sandbox socket boundary.
// The caller must separately authenticate the host and effective Nginx route.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function numericId(args) {
  const result = execFileSync('/usr/bin/id', args, { encoding: 'utf8', timeout: 5000 }).trim();
  if (!/^\d+(?: \d+)*$/.test(result)) throw new Error('Invalid account identity');
  return result.split(' ').map(Number);
}

function verifyAccess({ ingressUid, webGid, nginxUid, configuredGroups, workers, directory, socket }) {
  if (![ingressUid, webGid, nginxUid].every(x => Number.isSafeInteger(x) && x > 0) ||
      !Array.isArray(configuredGroups) || !configuredGroups.includes(webGid)) throw new Error('Sandbox web group unavailable');
  if (!Array.isArray(workers) || workers.length === 0 || workers.some(w => w.uid !== nginxUid || !w.groups.includes(webGid))) {
    throw new Error('Nginx workers lack sandbox group');
  }
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== ingressUid || directory.gid !== webGid ||
      (directory.mode & 0o777) !== 0o750 || !socket.isSocket() || socket.isSymbolicLink() ||
      socket.uid !== ingressUid || socket.gid !== webGid || (socket.mode & 0o777) !== 0o770) {
    throw new Error('Unsafe sandbox ingress socket');
  }
}

function nginxWorkers(proc = '/proc') {
  const workers = [];
  for (const pid of fs.readdirSync(proc).filter(x => /^\d+$/.test(x))) {
    try {
      const status = fs.readFileSync(`${proc}/${pid}/status`, 'utf8');
      if (!/^Name:\s*nginx\s*$/m.test(status)) continue;
      const uid = status.match(/^Uid:\s+\d+\s+(\d+)\s/m);
      const groups = status.match(/^Groups:\s*([\d\s]*)$/m);
      if (!uid || !groups) throw new Error('Invalid Nginx process');
      if (+uid[1] !== 0) workers.push({ uid: +uid[1], groups: groups[1].trim().split(/\s+/).filter(Boolean).map(Number) });
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  return workers;
}

function main() {
  if (execFileSync('/usr/bin/id', ['-gn', 'getprio-sandbox-ingress'], { encoding: 'utf8', timeout: 5000 }).trim() !== 'getprio-sandbox-web') {
    throw new Error('Unexpected sandbox group');
  }
  const [ingressUid] = numericId(['-u', 'getprio-sandbox-ingress']);
  const [webGid] = numericId(['-g', 'getprio-sandbox-ingress']);
  const [nginxUid] = numericId(['-u', 'www-data']);
  verifyAccess({ ingressUid, webGid, nginxUid, configuredGroups: numericId(['-G', 'www-data']), workers: nginxWorkers(),
    directory: fs.lstatSync('/run/getprio-sandbox'), socket: fs.lstatSync('/run/getprio-sandbox/ingress.sock') });
  console.log('Sandbox ingress and Nginx worker metadata checks passed.');
}
if (require.main === module) {
  try { main(); } catch { console.error('Sandbox ingress preflight failed.'); process.exitCode = 1; }
}
module.exports = { verifyAccess, nginxWorkers };

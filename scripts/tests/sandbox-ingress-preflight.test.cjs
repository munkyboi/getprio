'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyAccess, nginxWorkers } = require('../sandbox-ingress-preflight.cjs');

function fixture() {
  const inode = (kind, mode) => ({ uid: 201, gid: 301, mode, isSymbolicLink: () => false,
    isDirectory: () => kind === 'directory', isSocket: () => kind === 'socket' });
  return { ingressUid: 201, webGid: 301, nginxUid: 202, configuredGroups: [202, 301],
    workers: [{ uid: 202, groups: [202, 301] }], directory: inode('directory', 0o750), socket: inode('socket', 0o770) };
}

test('accepts only the dedicated socket and running Nginx group', () => {
  assert.doesNotThrow(() => verifyAccess(fixture()));
  for (const change of [
    x => { x.configuredGroups = [202]; },
    x => { x.workers = []; },
    x => { x.workers.push({ uid: 202, groups: [202] }); },
    x => { x.workers[0].uid = 999; },
    x => { x.directory.mode = 0o755; },
    x => { x.socket.gid = 999; },
    x => { x.socket.mode = 0o777; },
    x => { x.socket.isSymbolicLink = () => true; },
  ]) {
    const x = fixture(); change(x); assert.throws(() => verifyAccess(x));
  }
});

test('reads effective worker identity and supplementary groups from proc', () => {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-nginx-proc-'));
  try {
    for (const [pid, uid, groups] of [['1', '0', '0'], ['2', '202', '202 301']]) {
      fs.mkdirSync(path.join(proc, pid));
      fs.writeFileSync(path.join(proc, pid, 'status'), `Name:\tnginx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGroups:\t${groups}\n`);
    }
    assert.deepEqual(nginxWorkers(proc), [{ uid: 202, groups: [202, 301] }]);
    fs.writeFileSync(path.join(proc, '2', 'status'), 'Name:\tnginx\nUid:\t202\n');
    assert.throws(() => nginxWorkers(proc));
  } finally { fs.rmSync(proc, { recursive: true, force: true }); }
});

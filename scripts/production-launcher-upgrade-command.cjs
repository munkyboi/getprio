'use strict';

// This composition requires a separately authenticated loader and a frozen
// host. The standalone CLI deliberately refuses execution.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const DIRECTORY = '/root/getprio-runtime-lock';
const NEW_HASHES = Object.freeze({
  'production-release-launcher.cjs': '7f037ee26a954521b40e92c8cc39c10b28f3ef684ab6c4db48f67716ac55ab7d',
  'production-backend-bridge.cjs': '818f27d1006134987375509d8c3200cbb62dd627c65870339717fa3a37da16ee',
  'production-backend-adapter.py': '24190521f26d295b0d211a135f6fb7859324e1ac2389aa75a83e1d88ab3723e4',
  'production-release-pm2.py': '8cc224cd15efb15cf8036b3d343c5c3cfa3a0c31e680cbf072e15cdb6fe6299f',
  'maintenance-622-bounded.py': '497790fa24cac6dd2127c7d58af6f4ebf761848d70476b461668929f4e53d823',
  'production-source-install-recovery.py': 'cf2fe67c26485564eaa35a0aa6115acd06f30248bfac382db44a889909ac6cca',
});
const OLD_UNMEASURED = Object.freeze({'production-source-install-recovery.py': '422ba0f661b34a1c99acecf3bb6c176fff7643b3baab05533ce4537a0e9fe966'});
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function saveAnchor(journal, anchor) {
  if (!/^[a-f0-9]{64}$/.test(anchor)) throw new Error('Invalid upgrade anchor');
  const fd = fs.openSync(path.join(journal, 'caller-anchor'), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, anchor + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const dir = fs.openSync(journal, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

function makeUpgrade({ primitive, boundary, verify, directory = DIRECTORY, persist = saveAnchor }) {
  if (!primitive || [boundary, verify, persist].some((fn) => typeof fn !== 'function')) throw new Error('Trusted caller required');
  return ({ id, lockFd, replacements }) => {
    if (!/^[a-f0-9]{24}$/.test(id || '') || !Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024 ||
        !replacements || Object.keys(replacements).length !== Object.keys(NEW_HASHES).length ||
        Object.entries(NEW_HASHES).some(([name, hash]) => !Buffer.isBuffer(replacements[name]) || sha(replacements[name]) !== hash)) throw new Error('Invalid fixed upgrade input');
    const journal = path.join(directory, 'upgrade.' + id);
    const locked = () => boundary(lockFd);
    locked();
    const anchor = primitive.prepare({directory, journal, replacements, expectedHashes: NEW_HASHES, expectedUnmeasured: OLD_UNMEASURED, verify, boundary: locked});
    persist(journal, anchor);
    locked();
    primitive.apply({directory, journal, anchor, verify, boundary: locked});
    primitive.verifyComplete({directory, journal, anchor, verify, boundary: locked});
    return 'verified';
  };
}


// The caller must acquire the existing pending lock and authenticate this
// program before reading the protected operation-specific anchor.
function makeRecovery({ primitive, boundary, verify, directory = DIRECTORY, owner = 0 }) {
  if (!primitive || [boundary, verify].some((fn) => typeof fn !== 'function')) throw new Error('Trusted caller required');
  return ({ id, lockFd, completed }) => {
    if (!/^[a-f0-9]{24}$/.test(id || '') || !Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024 || typeof completed !== 'boolean') throw new Error('Invalid recovery input');
    const locked = () => boundary(lockFd), journal = path.join(directory, 'upgrade.' + id);
    locked();
    const dir = fs.lstatSync(journal);
    if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== owner || (dir.mode & 0o777) !== 0o700 || fs.realpathSync(journal) !== journal) throw new Error('Unsafe upgrade journal');
    const fd = fs.openSync(path.join(journal, 'caller-anchor'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let anchor;
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.uid !== owner || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size !== 65) throw new Error('Unsafe upgrade anchor');
      const raw = fs.readFileSync(fd, 'utf8');
      if (!/^[a-f0-9]{64}\n$/.test(raw)) throw new Error('Invalid upgrade anchor');
      anchor = raw.slice(0, -1);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const dirFd = fs.openSync(journal, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    locked();
    const args = {directory, journal, anchor, verify, boundary: locked, owner};
    return completed ? primitive.verifyComplete(args) : primitive.recover(args);
  };
}


// The loader supplies only already-authenticated fixed modules. Their bytes,
// interpreter and dependencies must be verified before calling this binding.
function makeInstalled({ primitive, command, closure }) {
  if (!command || !closure || typeof command.verifyBoundary !== 'function' ||
      typeof command.fixedRoots !== 'function' || typeof closure.assertMatches !== 'function') throw new Error('Trusted modules required');
  const workspaces = ['backend', 'developer-portal', 'frontend', 'platform-dashboard'].map((name) => path.join('/var/www/getprio', name));
  const options = { primitive, boundary: command.verifyBoundary,
    verify: (records) => closure.assertMatches(command.fixedRoots(), records, 0, workspaces) };
  return { upgrade: makeUpgrade(options), recover: makeRecovery(options) };
}

if (require.main === module) {
  console.error('Launcher upgrade requires an authenticated locked loader');
  process.exitCode = 1;
}
module.exports = { NEW_HASHES, OLD_UNMEASURED, saveAnchor, makeUpgrade, makeRecovery, makeInstalled };

'use strict';

// A protected baseline must be established independently on the target. This
// module inventories files only; the caller must hold the lock and freeze all
// writers, and must separately authenticate the interpreter and system loader.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MAX_FILES = 200000, MAX_BYTES = 2 * 1024 * 1024 * 1024;

function secureDirectory(directory, owner, ancestor = false) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.uid !== owner && !(ancestor && info.uid === 0)) || (info.mode & 0o022)) throw new Error('Unsafe runtime directory');
}

function inventory(roots, owner = 0) {
  if (!Array.isArray(roots) || roots.length === 0 || roots.some((item) => typeof item !== 'string' || !path.isAbsolute(item) || path.normalize(item) !== item)) throw new Error('Invalid runtime roots');
  if (new Set(roots).size !== roots.length) throw new Error('Duplicate runtime roots');
  const records = [], budget = { files: 0, bytes: 0 };
  for (const root of [...roots].sort()) {
    const ancestors = []; let parent = path.dirname(root);
    while (true) { ancestors.push(parent); if (parent === '/') break; parent = path.dirname(parent); }
    for (const ancestor of ancestors) secureDirectory(ancestor, owner, true);
    walk(root, owner, records, budget);
  }
  return records;
}

function walk(item, owner, records, budget) {
  const info = fs.lstatSync(item);
  budget.files += 1;
  if (budget.files > MAX_FILES) throw new Error('Runtime closure too large');
  if (info.isDirectory() && !info.isSymbolicLink()) {
    secureDirectory(item, owner);
    records.push({ path: item, type: 'directory', mode: info.mode & 0o777 });
    for (const name of fs.readdirSync(item).sort()) walk(path.join(item, name), owner, records, budget);
    return;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== owner || info.nlink !== 1 || (info.mode & 0o022)) throw new Error('Unsafe runtime file');
  budget.bytes += info.size;
  if (budget.bytes > MAX_BYTES) throw new Error('Runtime closure too large');
  const fd = fs.openSync(item, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size || opened.uid !== owner || opened.nlink !== 1 || (opened.mode & 0o022)) throw new Error('Runtime file changed');
    const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
    let total = 0;
    for (;;) { const count = fs.readSync(fd, buffer, 0, buffer.length, null); if (!count) break; total += count; if (total > opened.size) throw new Error('Runtime file changed'); hash.update(buffer.subarray(0, count)); }
    if (total !== opened.size) throw new Error('Runtime file changed');
    records.push({ path: item, type: 'file', mode: opened.mode & 0o777, size: opened.size, sha256: hash.digest('hex') });
  } finally { fs.closeSync(fd); }
}

function assertMatches(roots, expected, owner = 0) {
  if (!Array.isArray(expected) || JSON.stringify(inventory(roots, owner)) !== JSON.stringify(expected)) throw new Error('Runtime closure differs from protected baseline');
  return 'verified';
}
module.exports = { inventory, assertMatches };

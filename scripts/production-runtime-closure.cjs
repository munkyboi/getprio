'use strict';

// A protected baseline must be established independently on the target. This
// module inventories files only; the caller must hold the lock and freeze all
// writers, and must separately authenticate the interpreter and system loader.
// Workspace directories are metadata only; callers must include each loaded
// workspace code file or subtree explicitly in roots to authenticate it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MAX_FILES = 200000, MAX_BYTES = 2 * 1024 * 1024 * 1024;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function mountDevice(device) {
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & ~0xfffn);
  const minor = (device & 0xffn) | ((device >> 12n) & ~0xffn);
  return `${major}:${minor}`;
}

function parseMounts(raw) {
  if (typeof raw !== 'string' || !raw.endsWith('\n') || Buffer.byteLength(raw) > 2 * 1024 * 1024) throw new Error('Mount topology unavailable');
  const counts = new Map();
  for (const line of raw.trimEnd().split('\n')) {
    const parts = line.split(' '), separator = parts.indexOf('-');
    if (separator < 6 || parts.length < separator + 4 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || !/^\d+:\d+$/.test(parts[2])) throw new Error('Mount topology unavailable');
    counts.set(parts[2], (counts.get(parts[2]) || 0) + 1);
  }
  if (counts.size === 0) throw new Error('Mount topology unavailable');
  return counts;
}

function secureDirectory(directory, owner, ancestor = false) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.uid !== owner && !(ancestor && info.uid === 0)) || (info.mode & 0o022)) throw new Error('Unsafe runtime directory');
}

function resolveContained(base, target, roots, owner, depth = 0) {
  if (depth > 40) throw new Error('Unsafe runtime link');
  const parts = target.split(path.sep).filter(Boolean);
  let current = path.isAbsolute(target) ? '/' : base;
  const allowed = (value) => roots.some((root) => value === root || value.startsWith(root + path.sep) || root.startsWith(value === '/' ? '/' : value + path.sep));
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] === '.') continue;
    if (parts[index] === '..') {
      current = path.dirname(current);
      if (!allowed(current)) throw new Error('Unsafe runtime link');
      continue;
    }
    current = path.join(current, parts[index]);
    if (!allowed(current)) throw new Error('Unsafe runtime link');
    const info = fs.lstatSync(current);
    if (info.isSymbolicLink()) {
      if (info.uid !== owner) throw new Error('Unsafe runtime link');
      const next = [fs.readlinkSync(current), ...parts.slice(index + 1)].join(path.sep);
      return resolveContained(path.dirname(current), next, roots, owner, depth + 1);
    }
    if (info.isDirectory()) secureDirectory(current, owner, true);
  }
  return current;
}

function checkAncestors(directory, owner) {
  let parent = directory;
  for (;;) {
    secureDirectory(parent, owner, true);
    if (parent === '/') break;
    parent = path.dirname(parent);
  }
}

function inventory(roots, owner = 0, workspaceDirs = []) {
  if (!Array.isArray(roots) || roots.length === 0 || roots.some((item) => typeof item !== 'string' || !path.isAbsolute(item) || path.normalize(item) !== item)) throw new Error('Invalid runtime roots');
  if (new Set(roots).size !== roots.length) throw new Error('Duplicate runtime roots');
  if (!Array.isArray(workspaceDirs) || workspaceDirs.some((item) => typeof item !== 'string' || !path.isAbsolute(item) || path.normalize(item) !== item) || new Set(workspaceDirs).size !== workspaceDirs.length) throw new Error('Invalid workspace directories');
  if (roots.some((root) => fs.lstatSync(root).isSymbolicLink())) throw new Error('Unsafe runtime root');
  const records = [], budget = { files: 0, bytes: 0, inodes: new Map(), mounts: null };
  for (const directory of [...workspaceDirs].sort(compare)) {
    checkAncestors(directory, owner);
    secureDirectory(directory, owner);
    records.push({ path: directory, type: 'workspace', mode: fs.lstatSync(directory).mode & 0o777 });
  }
  for (const root of [...roots].sort(compare)) {
    checkAncestors(path.dirname(root), owner);
    walk(root, owner, records, budget, roots, workspaceDirs);
  }
  if (budget.mounts !== null) {
    const after = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    if (after !== budget.mounts) throw new Error('Mount topology changed');
    const counts = parseMounts(after);
    for (const group of budget.inodes.values()) {
      if (group.paths.size !== group.links || counts.get(group.device) !== 1) throw new Error('Runtime hardlink topology unavailable');
    }
  }
  return records;
}

function recordLink(item, owner, records, roots, workspaceDirs, info) {
  if (info.uid !== owner) throw new Error('Unsafe runtime link');
  const target = fs.readlinkSync(item), resolved = resolveContained(path.dirname(item), target, [...roots, ...workspaceDirs], owner);
  const workspace = workspaceDirs.includes(resolved);
  if (Buffer.byteLength(target) > 4096 || (!workspace && !roots.some((root) => resolved === root || resolved.startsWith(root + path.sep))) || resolved !== fs.realpathSync(item)) throw new Error('Unsafe runtime link');
  records.push({ path: item, type: 'link', target });

}

function recordFile(item, owner, records, budget, info) {
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== owner || info.nlink < 1 || (info.mode & 0o022)) throw new Error('Unsafe runtime file');
  budget.bytes += info.size;
  if (budget.bytes > MAX_BYTES) throw new Error('Runtime closure too large');
  const fd = fs.openSync(item, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size || opened.uid !== owner || opened.nlink !== info.nlink || (opened.mode & 0o022)) throw new Error('Runtime file changed');
    if (opened.nlink > 1) {
      if (budget.mounts === null) budget.mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8');
      const exact = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(item, { bigint: true });
      if (exact.dev !== named.dev || exact.ino !== named.ino || exact.nlink !== BigInt(opened.nlink)) throw new Error('Runtime file changed');
      const key = `${exact.dev}:${exact.ino}`;
      const group = budget.inodes.get(key) || { links: opened.nlink, device: mountDevice(exact.dev), paths: new Set() };
      if (group.links !== opened.nlink) throw new Error('Runtime file changed');
      group.paths.add(item);
      budget.inodes.set(key, group);
    }
    const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
    let total = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      total += count;
      if (total > opened.size) throw new Error('Runtime file changed');
      hash.update(buffer.subarray(0, count));
    }
    if (total !== opened.size) throw new Error('Runtime file changed');
    records.push({ path: item, type: 'file', mode: opened.mode & 0o777, size: opened.size, links: opened.nlink, sha256: hash.digest('hex') });
  } finally { fs.closeSync(fd); }
}

function walk(item, owner, records, budget, roots, workspaceDirs) {
  const info = fs.lstatSync(item);
  budget.files += 1;
  if (budget.files > MAX_FILES) throw new Error('Runtime closure too large');
  if (info.isSymbolicLink()) {
    recordLink(item, owner, records, roots, workspaceDirs, info);
    return;
  }
  if (info.isDirectory() && !info.isSymbolicLink()) {
    secureDirectory(item, owner);
    records.push({ path: item, type: 'directory', mode: info.mode & 0o777 });
    for (const name of fs.readdirSync(item).sort(compare)) walk(path.join(item, name), owner, records, budget, roots, workspaceDirs);
    return;
  }
  recordFile(item, owner, records, budget, info);
}

function assertMatches(roots, expected, owner = 0, workspaceDirs = []) {
  if (!Array.isArray(expected) || JSON.stringify(inventory(roots, owner, workspaceDirs)) !== JSON.stringify(expected)) throw new Error('Runtime closure differs from protected baseline');
  return 'verified';
}
module.exports = { inventory, assertMatches, mountDevice, parseMounts };

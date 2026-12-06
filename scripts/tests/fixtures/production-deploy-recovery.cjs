'use strict';
// Synthetic-only prototype. Never use on a production tree.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');
function safeRoot(root) {
  const resolved = fs.realpathSync(root);
  if (!/^\/private\/tmp\/getprio-static-recovery-fixture-[A-Za-z0-9]+$/.test(resolved) && !/^\/tmp\/getprio-static-recovery-fixture-[A-Za-z0-9]+$/.test(resolved)) throw new Error('Synthetic fixture root required');
  return resolved;
}
function safeFile(root, relative) {
  if (!relative || path.isAbsolute(relative) || relative.split('/').some((x) => !x || x === '.' || x === '..')) throw new Error('Invalid relative path');
  let parent = root;
  for (const segment of relative.split('/').slice(0, -1)) {
    parent = path.join(parent, segment);
    const st = fs.lstatSync(parent);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Unsafe path ancestor');
  }
  return path.join(root, relative);
}
function readState(file) {
  let st;
  try { st = fs.lstatSync(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error('Unsafe target');
  return { sha: hash(fs.readFileSync(file)), mode: st.mode & 0o777 };
}
function syncDir(dir) { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function validateTemp(file, bytes, mode) {
  const temp = `${file}.fixture-recovery`;
  const actual = readState(temp);
  if (actual && (actual.sha !== hash(bytes) || actual.mode !== mode)) throw new Error('Unverified recovery temporary');
  return actual !== null;
}
function writeAtomic(file, bytes, mode) {
  const tmp = `${file}.fixture-recovery`;
  if (validateTemp(file, bytes, mode)) { fs.unlinkSync(tmp); syncDir(path.dirname(tmp)); }
  const fd = fs.openSync(tmp, 'wx', mode);
  try { fs.fchmodSync(fd, mode); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file); syncDir(path.dirname(file));
}
function assertPrivateDirectory(directory) {
  const st = fs.lstatSync(directory);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.geteuid() || (st.mode & 0o077)) throw new Error('Unsafe private directory');
}
function stageFiles(root, relative = 'stage') {
  const base = safeFile(root, relative + '/placeholder');
  const dir = path.dirname(base);
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = `${relative}/${entry.name}`;
    if (entry.isSymbolicLink()) throw new Error('Unsafe staged entry');
    if (entry.isDirectory()) return stageFiles(root, name);
    if (!entry.isFile()) throw new Error('Unsafe staged entry');
    return [name];
  }).sort();
}
function prepareUnlocked(fixture, entries, expectedInventoryDigest) {
  const root = safeRoot(fixture);
  if (!entries.length || new Set(entries.map((entry) => entry.target)).size !== entries.length) throw new Error('Duplicate or empty target inventory');
  const inventory = Buffer.from(JSON.stringify(entries));
  if (hash(inventory) !== expectedInventoryDigest) throw new Error('Inventory anchor mismatch');
  const staged = entries.map((entry) => entry.staged).sort();
  if (new Set(staged).size !== entries.length || JSON.stringify(staged) !== JSON.stringify(stageFiles(root))) throw new Error('Incomplete staged inventory');
  for (const entry of entries) {
    if (!entry.staged.startsWith('stage/') || entry.target !== 'live/' + entry.staged.slice(6)) throw new Error('Unsafe target mapping');
    readState(safeFile(root, entry.target));
    const stagedState = readState(safeFile(root, entry.staged));
    if (!stagedState || !entry.expected || stagedState.sha !== entry.expected.sha || stagedState.mode !== entry.expected.mode) throw new Error('Staged artifact does not match anchored inventory');
  }
  assertPrivateDirectory(root);
  const state = path.join(root, 'state');
  if (fs.existsSync(state)) throw new Error('Existing or interrupted preparation; retain state for review');
  fs.mkdirSync(state, { mode: 0o700 }); syncDir(root);
  const records = entries.map((entry, i) => {
    const target = safeFile(root, entry.target); const staged = safeFile(root, entry.staged);
    const old = readState(target); const next = entry.expected;
    if (!next) throw new Error('Anchored staged file missing');
    if (old) writeAtomic(path.join(state, `${i}.before`), fs.readFileSync(target), 0o600);
    return { target: entry.target, old, next };
  });
  const manifest = Buffer.from(JSON.stringify(records)); writeAtomic(path.join(state, 'manifest.json'), manifest, 0o600);
  return hash(manifest); // caller must retain this digest separately
}
function publishUnlocked(fixture, entries, expectedInventoryDigest, manifestDigest, hooks = {}) {
  const root = safeRoot(fixture); const state = path.join(root, 'state');
  assertPrivateDirectory(root); assertPrivateDirectory(state);
  if (hash(Buffer.from(JSON.stringify(entries))) !== expectedInventoryDigest) throw new Error('Inventory anchor mismatch');
  const manifest = fs.readFileSync(path.join(state, 'manifest.json'));
  if (hash(manifest) !== manifestDigest) throw new Error('Manifest anchor mismatch');
  const records = JSON.parse(manifest);
  if (records.length !== entries.length) throw new Error('Inventory length mismatch');
  // Capture and authenticate all bytes before writing; later stage mutation
  // cannot alter the already verified buffers used for publication.
  const captured = entries.map((entry, i) => {
    const record = records[i];
    if (record.target !== entry.target || JSON.stringify(record.next) !== JSON.stringify(entry.expected)) throw new Error('Inventory mismatch');
    if (JSON.stringify(readState(safeFile(root, entry.target))) !== JSON.stringify(record.old)) throw new Error('Target drift');
    const file = safeFile(root, entry.staged);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o777) !== entry.expected.mode) throw new Error('Unsafe staged artifact');
      const bytes = fs.readFileSync(fd);
      if (hash(bytes) !== entry.expected.sha) throw new Error('Staged artifact mismatch');
      return bytes;
    } finally { fs.closeSync(fd); }
  });
  if (hooks.afterCapture) hooks.afterCapture();
  // A cooperating writer cannot pass the lock. Recheck the entire set after
  // capture, then each path immediately before its write; uncooperative
  // writers still require an external freeze (this is not an atomic CAS).
  entries.forEach((entry, i) => {
    if (JSON.stringify(readState(safeFile(root, entry.target))) !== JSON.stringify(records[i].old)) throw new Error('Target drift before publication');
  });
  entries.forEach((entry, i) => {
    if (JSON.stringify(readState(safeFile(root, entry.target))) !== JSON.stringify(records[i].old)) throw new Error('Target drift during publication');
    writeAtomic(safeFile(root, entry.target), captured[i], entry.expected.mode);
  });
}

function recoverUnlocked(fixture, expectedDigest, hooks = {}) {
  const root = safeRoot(fixture); const state = path.join(root, 'state'); assertPrivateDirectory(root); assertPrivateDirectory(state); const manifest = fs.readFileSync(path.join(state, 'manifest.json'));
  if (hash(manifest) !== expectedDigest) throw new Error('Anchor mismatch');
  const records = JSON.parse(manifest);
  // Verify every target and before-image before writing any restoration.
  records.forEach((record, i) => {
    const current = readState(safeFile(root, record.target));
    if (JSON.stringify(current) !== JSON.stringify(record.old) && JSON.stringify(current) !== JSON.stringify(record.next)) throw new Error('Target drift');
    if (record.old) {
      const bytes = fs.readFileSync(path.join(state, `${i}.before`));
      if (hash(bytes) !== record.old.sha) throw new Error('Before-image mismatch');
      validateTemp(safeFile(root, record.target), bytes, record.old.mode);
    }
  });
  records.forEach((record, i) => {
    const target = safeFile(root, record.target);
    if (!record.old) { if (fs.existsSync(target)) { fs.unlinkSync(target); syncDir(path.dirname(target)); } }
    else writeAtomic(target, fs.readFileSync(path.join(state, `${i}.before`)), record.old.mode);
    if (hooks.afterRestore) hooks.afterRestore(i);
  });
}
function withWriterLock(fixture, callback) {
  const root = safeRoot(fixture); assertPrivateDirectory(root);
  const lock = path.join(root, '.fixture-writer-lock');
  try { fs.mkdirSync(lock, { mode: 0o700 }); } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Writer lock held or stale; retain for review');
    throw error;
  }
  syncDir(root);
  try { return callback(); }
  finally { fs.rmdirSync(lock); syncDir(root); }
}
const prepare = (fixture, ...args) => withWriterLock(fixture, () => prepareUnlocked(fixture, ...args));
const publish = (fixture, ...args) => withWriterLock(fixture, () => publishUnlocked(fixture, ...args));
const recover = (fixture, ...args) => withWriterLock(fixture, () => recoverUnlocked(fixture, ...args));
module.exports = { prepare, publish, recover };

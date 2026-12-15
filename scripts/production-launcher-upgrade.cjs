'use strict';

// Inert primitive: a trusted caller must authenticate the programs, hold the
// production writer lock, freeze other writers and pin this module first.
// Partial or foreign temporary files require inspection; they are never erased.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const HASH = /^[a-f0-9]{64}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const ALLOWED = new Set(['production-release-launcher.cjs', 'production-backend-bridge.cjs',
  'production-backend-adapter.py', 'production-release-pm2.py', 'maintenance-622-bounded.py',
  'production-source-install-recovery.py']);
const UNMEASURED = new Set(['production-source-install-recovery.py']);
const compare = (a, b) => {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};
const digest = (data) => crypto.createHash('sha256').update(data).digest('hex');

function privateDirectory(directory, owner) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== owner ||
      (info.mode & 0o777) !== 0o700 || fs.realpathSync(directory) !== directory) throw new Error('Unsafe upgrade directory');
}

function privateBytes(file, owner, max = 64 * 1024 * 1024) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== owner || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size > max) throw new Error('Unsafe upgrade file');
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== info.size) throw new Error('Upgrade file changed');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function newFile(directory, name, bytes) {
  const file = path.join(directory, name);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDirectory(directory);
}

function newOrExact(directory, name, bytes, owner) {
  try { newFile(directory, name, bytes); }
  catch (error) {
    if (error.code !== 'EEXIST' || !privateBytes(path.join(directory, name), owner).equals(bytes)) throw error;
    const fd = fs.openSync(path.join(directory, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    syncDirectory(directory);
  }
}

function replacementRecords(records, directory, replacements, excluded = []) {
  if (!Array.isArray(records)) throw new Error('Invalid runtime baseline');
  const remaining = new Set(Object.keys(replacements).filter((name) => !excluded.includes(name)));
  const next = records.map((record) => {
    const name = path.basename(record?.path || '');
    if (record?.path !== path.join(directory, name) || !remaining.has(name)) return record;
    if (record.type !== 'file' || record.mode !== 0o600 || record.links !== 1 || !HASH.test(record.sha256 || '')) throw new Error('Invalid program baseline');
    remaining.delete(name);
    return { ...record, size: replacements[name].length, sha256: digest(replacements[name]) };
  });
  if (remaining.size) throw new Error('Program baseline missing');
  return next;
}

function prepare({ directory, journal, replacements, expectedHashes, expectedUnmeasured = {}, verify, boundary, owner = process.getuid() }) {
  if (typeof verify !== 'function' || typeof boundary !== 'function') throw new Error('Trusted caller required');
  boundary();
  privateDirectory(directory, owner);
  if (path.dirname(journal) !== directory || !/^upgrade\.[a-f0-9]{24}$/.test(path.basename(journal)) || fs.existsSync(journal)) throw new Error('Invalid upgrade journal');
  const names = Object.keys(replacements || {}).sort(compare);
  if (!names.length || names.length > 32 || JSON.stringify(names) !== JSON.stringify(Object.keys(expectedHashes || {}).sort(compare)) ||
      names.some((name) => !NAME.test(name) || !ALLOWED.has(name) || !HASH.test(expectedHashes[name] || '') || !Buffer.isBuffer(replacements[name]) || replacements[name].length > 4 * 1024 * 1024 || digest(replacements[name]) !== expectedHashes[name])) throw new Error('Invalid authenticated replacements');
  const excluded = Object.keys(expectedUnmeasured).sort(compare);
  if (JSON.stringify(excluded) !== JSON.stringify(names.filter((name) => UNMEASURED.has(name)).sort(compare)) ||
      excluded.some((name) => !HASH.test(expectedUnmeasured[name] || ''))) throw new Error('Invalid unmeasured program anchors');
  const baselinePath = path.join(directory, 'production-runtime-baseline.json');
  const baselineBytes = privateBytes(baselinePath, owner);
  const oldRecords = JSON.parse(baselineBytes.toString('utf8'));
  if (Array.isArray(oldRecords) && oldRecords.some((record) => excluded.some((name) => record?.path === path.join(directory, name)))) throw new Error('Unexpected unmeasured program in baseline');
  const nextRecords = replacementRecords(oldRecords, directory, replacements, excluded);
  const originals = {};
  for (const name of names) {
    originals[name] = privateBytes(path.join(directory, name), owner, 4 * 1024 * 1024);
    const record = oldRecords.find((item) => item.path === path.join(directory, name));
    if (excluded.includes(name) ? digest(originals[name]) !== expectedUnmeasured[name] :
        (!record || record.size !== originals[name].length || record.sha256 !== digest(originals[name]))) throw new Error('Original program differs from baseline');
  }
  verify(oldRecords);
  boundary();
  fs.mkdirSync(journal, { mode: 0o700 });
  syncDirectory(directory);
  newFile(journal, 'old-baseline', baselineBytes);
  for (const name of names) {
    newFile(journal, 'old.' + name, originals[name]);
    newFile(journal, 'new.' + name, replacements[name]);
  }
  const manifest = Buffer.from(JSON.stringify({ names, unmeasured: excluded, oldBaseline: digest(baselineBytes), nextBaseline: digest(Buffer.from(JSON.stringify(nextRecords))), old: Object.fromEntries(names.map((name) => [name, digest(originals[name])])), next: expectedHashes }));
  newFile(journal, 'manifest.json', manifest);
  newFile(journal, 'next-baseline', Buffer.from(JSON.stringify(nextRecords)));
  boundary();
  return digest(manifest);
}

function apply({ directory, journal, anchor, verify, boundary, owner = process.getuid(), afterReplace = () => {}, afterComplete = () => {} }) {
  if ([verify, boundary, afterReplace, afterComplete].some((value) => typeof value !== 'function') || !HASH.test(anchor || '')) throw new Error('Trusted caller and anchor required');
  boundary();
  privateDirectory(directory, owner);
  privateDirectory(journal, owner);
  if (path.dirname(journal) !== directory || !/^upgrade\.[a-f0-9]{24}$/.test(path.basename(journal))) throw new Error('Invalid upgrade journal');
  const manifestBytes = privateBytes(path.join(journal, 'manifest.json'), owner);
  if (digest(manifestBytes) !== anchor) throw new Error('Upgrade anchor mismatch');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const names = manifest.names;
  if (!Array.isArray(names) || !names.length || names.length > 32 || new Set(names).size !== names.length || names.some((name) => typeof name !== 'string' || !NAME.test(name) || !ALLOWED.has(name))) throw new Error('Invalid upgrade manifest');
  if (JSON.stringify(manifest.unmeasured) !== JSON.stringify(names.filter((name) => UNMEASURED.has(name)).sort(compare))) throw new Error('Invalid unmeasured inventory');
  const oldBaseline = privateBytes(path.join(journal, 'old-baseline'), owner);
  const nextBaseline = privateBytes(path.join(journal, 'next-baseline'), owner);
  if (digest(oldBaseline) !== manifest.oldBaseline || digest(nextBaseline) !== manifest.nextBaseline) throw new Error('Upgrade baseline mismatch');
  const baselinePath = path.join(directory, 'production-runtime-baseline.json');
  if (digest(privateBytes(baselinePath, owner)) !== manifest.oldBaseline) throw new Error('Baseline changed during upgrade');
  for (const name of names) {
    if (!HASH.test(manifest.old?.[name] || '') || !HASH.test(manifest.next?.[name] || '') ||
        digest(privateBytes(path.join(journal, 'old.' + name), owner, 4 * 1024 * 1024)) !== manifest.old[name] ||
        digest(privateBytes(path.join(journal, 'new.' + name), owner, 4 * 1024 * 1024)) !== manifest.next[name] ||
        digest(privateBytes(path.join(directory, name), owner, 4 * 1024 * 1024)) !== manifest.old[name]) throw new Error('Upgrade program mismatch');
  }
  const oldRecords = JSON.parse(oldBaseline.toString('utf8'));
  const nextRecords = JSON.parse(nextBaseline.toString('utf8'));
  verify(oldRecords);
  boundary();
  for (const [index, name] of names.entries()) {
    if (digest(privateBytes(path.join(directory, name), owner, 4 * 1024 * 1024)) !== manifest.old[name]) throw new Error('Program changed during upgrade');
    fs.renameSync(path.join(journal, 'new.' + name), path.join(directory, name));
    syncDirectory(directory); syncDirectory(journal);
    afterReplace(index, name);
    boundary();
  }
  verify(nextRecords);
  if (digest(privateBytes(baselinePath, owner)) !== manifest.oldBaseline) throw new Error('Baseline changed during upgrade');
  fs.renameSync(path.join(journal, 'next-baseline'), baselinePath);
  syncDirectory(directory); syncDirectory(journal);
  verify(nextRecords);
  boundary();
  newFile(journal, 'complete', Buffer.from('verified\n'));
  afterComplete();
  return 'upgraded';
}

// Caller must hold the existing pending operation lock; this never clears it.
function recover({ directory, journal, anchor, verify, boundary, owner = process.getuid(), afterRestore = () => {}, afterStaged = () => {}, afterBaselineStaged = () => {}, afterRecovered = () => {} }) {
  if ([verify, boundary, afterRestore, afterStaged, afterBaselineStaged, afterRecovered].some((value) => typeof value !== 'function') || !HASH.test(anchor || '')) throw new Error('Trusted recovery caller required');
  boundary();
  privateDirectory(directory, owner); privateDirectory(journal, owner);
  if (path.dirname(journal) !== directory || !/^upgrade\.[a-f0-9]{24}$/.test(path.basename(journal)) || fs.existsSync(path.join(journal, 'complete'))) throw new Error('Invalid recovery journal');
  const bytes = privateBytes(path.join(journal, 'manifest.json'), owner);
  if (digest(bytes) !== anchor) throw new Error('Upgrade anchor mismatch');
  const manifest = JSON.parse(bytes.toString('utf8')), names = manifest.names;
  if (!Array.isArray(names) || !names.length || names.length > 32 || new Set(names).size !== names.length || names.some((name) => typeof name !== 'string' || !NAME.test(name) || !ALLOWED.has(name))) throw new Error('Invalid upgrade manifest');
  if (JSON.stringify(manifest.unmeasured) !== JSON.stringify(names.filter((name) => UNMEASURED.has(name)).sort(compare))) throw new Error('Invalid unmeasured inventory');
  const oldBaseline = privateBytes(path.join(journal, 'old-baseline'), owner);
  if (digest(oldBaseline) !== manifest.oldBaseline) throw new Error('Original baseline mismatch');
  const baselinePath = path.join(directory, 'production-runtime-baseline.json');
  const currentBaseline = privateBytes(baselinePath, owner);
  if (![manifest.oldBaseline, manifest.nextBaseline].includes(digest(currentBaseline))) throw new Error('Unknown current baseline');
  const oldRecords = JSON.parse(oldBaseline.toString('utf8')), current = {};
  for (const name of names) {
    if (!HASH.test(manifest.old?.[name] || '') || !HASH.test(manifest.next?.[name] || '')) throw new Error('Invalid program hashes');
    const backup = privateBytes(path.join(journal, 'old.' + name), owner, 4 * 1024 * 1024);
    const actual = privateBytes(path.join(directory, name), owner, 4 * 1024 * 1024);
    if (digest(backup) !== manifest.old[name] || ![manifest.old[name], manifest.next[name]].includes(digest(actual))) throw new Error('Unknown program state');
    current[name] = actual;
  }
  verify(replacementRecords(oldRecords, directory, current, manifest.unmeasured));
  boundary();
  for (const [index, name] of names.entries()) {
    const data = privateBytes(path.join(journal, 'old.' + name), owner, 4 * 1024 * 1024);
    newOrExact(journal, 'restore.' + name, data, owner);
    afterStaged(index, name);
    fs.renameSync(path.join(journal, 'restore.' + name), path.join(directory, name));
    syncDirectory(directory); syncDirectory(journal);
    afterRestore(index, name);
    boundary();
  }
  verify(oldRecords);
  newOrExact(journal, 'restore-baseline', oldBaseline, owner);
  afterBaselineStaged();
  fs.renameSync(path.join(journal, 'restore-baseline'), baselinePath);
  syncDirectory(directory); syncDirectory(journal);
  verify(oldRecords);
  boundary();
  newOrExact(journal, 'recovered', Buffer.from('verified\n'), owner);
  afterRecovered();
  return 'recovered';
}

// A caller may reconcile a completed upgrade, but must decide separately
// whether it is safe to clear the retained pending operation marker.
function verifyComplete({ directory, journal, anchor, verify, boundary, owner = process.getuid() }) {
  if (typeof verify !== 'function' || typeof boundary !== 'function' || !HASH.test(anchor || '')) throw new Error('Trusted verification caller required');
  boundary(); privateDirectory(directory, owner); privateDirectory(journal, owner);
  if (path.dirname(journal) !== directory || !/^upgrade\.[a-f0-9]{24}$/.test(path.basename(journal))) throw new Error('Invalid upgrade journal');
  if (!privateBytes(path.join(journal, 'complete'), owner).equals(Buffer.from('verified\n'))) throw new Error('Completion marker mismatch');
  const manifestBytes = privateBytes(path.join(journal, 'manifest.json'), owner);
  if (digest(manifestBytes) !== anchor) throw new Error('Upgrade anchor mismatch');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (!Array.isArray(manifest.names) || !manifest.names.length || manifest.names.some((name) => !ALLOWED.has(name)) ||
      JSON.stringify(manifest.unmeasured) !== JSON.stringify(manifest.names.filter((name) => UNMEASURED.has(name)).sort(compare))) throw new Error('Invalid upgrade manifest');
  for (const name of manifest.names) {
    if (!HASH.test(manifest.next?.[name] || '') || digest(privateBytes(path.join(directory, name), owner, 4 * 1024 * 1024)) !== manifest.next[name]) throw new Error('Completed program mismatch');
  }
  const baseline = privateBytes(path.join(directory, 'production-runtime-baseline.json'), owner);
  if (digest(baseline) !== manifest.nextBaseline) throw new Error('Completed baseline mismatch');
  verify(JSON.parse(baseline.toString('utf8')));
  const baselineFd = fs.openSync(path.join(directory, 'production-runtime-baseline.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(baselineFd); } finally { fs.closeSync(baselineFd); }
  const marker = fs.openSync(path.join(journal, 'complete'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(marker); } finally { fs.closeSync(marker); }
  syncDirectory(journal); syncDirectory(directory);
  boundary();
  return 'verified';
}

if (require.main === module) {
  console.error('Launcher upgrade requires an authenticated locked caller');
  process.exitCode = 1;
}
module.exports = { prepare, apply, recover, verifyComplete, replacementRecords };

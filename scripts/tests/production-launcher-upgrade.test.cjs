'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { prepare, apply, recover, verifyComplete } = require('../production-launcher-upgrade.cjs');
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const names = ['production-backend-adapter.py', 'production-release-pm2.py'];
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'getprio-upgrade-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const records = [];
  for (const name of names) {
    const file = path.join(directory, name), data = Buffer.from('old-' + name);
    fs.writeFileSync(file, data, { mode: 0o600 });
    records.push({ path: file, type: 'file', mode: 0o600, size: data.length, links: 1, sha256: hash(data) });
  }
  const baseline = path.join(directory, 'production-runtime-baseline.json');
  fs.writeFileSync(baseline, JSON.stringify(records), { mode: 0o600 });
  const replacements = Object.fromEntries(names.map((name) => [name, Buffer.from('new-' + name)]));
  const expectedHashes = Object.fromEntries(names.map((name) => [name, hash(replacements[name])]));
  const journal = path.join(directory, 'upgrade.' + 'a'.repeat(24));
  let boundaries = 0;
  const boundary = () => { boundaries++; };
  const verify = (list) => { for (const item of list) assert.equal(hash(fs.readFileSync(item.path)), item.sha256); };
  return { directory, journal, baseline, records, replacements, expectedHashes, boundary, verify, boundaries: () => boundaries };
}

test('anchors before changes, then swaps programs and baseline while retaining backups', (t) => {
  const f = fixture(t), anchor = prepare(f);
  assert.equal(fs.readFileSync(f.baseline, 'utf8'), JSON.stringify(f.records));
  assert.equal(fs.readFileSync(path.join(f.directory, names[0]), 'utf8'), 'old-' + names[0]);
  assert.equal(apply({ ...f, anchor }), 'upgraded');
  assert.equal(fs.readFileSync(path.join(f.directory, names[0]), 'utf8'), 'new-' + names[0]);
  assert.equal(fs.readFileSync(path.join(f.journal, 'old.' + names[0]), 'utf8'), 'old-' + names[0]);
  assert.equal(fs.readFileSync(path.join(f.journal, 'complete'), 'utf8'), 'verified\n');
  assert.equal(verifyComplete({ ...f, anchor }), 'verified');
  assert.ok(f.boundaries() >= 5);
});

test('recovery resumes exact staged files and completed recovery marker', (t) => {
  const f = fixture(t), anchor = prepare(f);
  assert.throws(() => apply({ ...f, anchor, afterReplace: () => { throw new Error('interrupted'); } }), /interrupted/);
  assert.throws(() => recover({ ...f, anchor, afterStaged: () => { throw new Error('staged'); } }), /staged/);
  assert.throws(() => recover({ ...f, anchor, afterBaselineStaged: () => { throw new Error('baseline staged'); } }), /baseline staged/);
  assert.throws(() => recover({ ...f, anchor, afterRecovered: () => { throw new Error('marker written'); } }), /marker written/);
  assert.equal(recover({ ...f, anchor }), 'recovered');
  assert.equal(fs.readFileSync(f.baseline, 'utf8'), JSON.stringify(f.records));
});

test('completed upgrade is reconciled after caller interruption', (t) => {
  const f = fixture(t), anchor = prepare(f);
  assert.throws(() => apply({ ...f, anchor, afterComplete: () => { throw new Error('caller interrupted'); } }), /caller interrupted/);
  assert.equal(verifyComplete({ ...f, anchor }), 'verified');
  assert.throws(() => recover({ ...f, anchor }), /Invalid recovery journal/);
});

test('completion reconciliation refuses a durability failure', (t) => {
  const f = fixture(t), anchor = prepare(f);
  apply({ ...f, anchor });
  const original = fs.fsyncSync;
  fs.fsyncSync = () => { throw new Error('synthetic fsync failure'); };
  try { assert.throws(() => verifyComplete({ ...f, anchor }), /fsync failure/); }
  finally { fs.fsyncSync = original; }
  assert.equal(verifyComplete({ ...f, anchor }), 'verified');
});

test('recovery refuses a foreign staged restore file', (t) => {
  const f = fixture(t), anchor = prepare(f);
  assert.throws(() => apply({ ...f, anchor, afterReplace: () => { throw new Error('interrupted'); } }), /interrupted/);
  fs.writeFileSync(path.join(f.journal, 'restore.' + names[0]), 'foreign', { mode: 0o600 });
  assert.throws(() => recover({ ...f, anchor }), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(f.journal, 'restore.' + names[0]), 'utf8'), 'foreign');
});

test('interruption after first replacement retains anchored journal and old baseline', (t) => {
  const f = fixture(t), anchor = prepare(f);
  assert.throws(() => apply({ ...f, anchor, afterReplace: () => { throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(fs.readFileSync(f.baseline, 'utf8'), JSON.stringify(f.records));
  assert.equal(fs.readFileSync(path.join(f.journal, 'old.' + names[0]), 'utf8'), 'old-' + names[0]);
  assert.equal(fs.existsSync(path.join(f.journal, 'complete')), false);
  assert.equal(recover({ ...f, anchor }), 'recovered');
  assert.equal(fs.readFileSync(path.join(f.directory, names[0]), 'utf8'), 'old-' + names[0]);
  assert.equal(fs.readFileSync(f.baseline, 'utf8'), JSON.stringify(f.records));
  assert.equal(fs.readFileSync(path.join(f.journal, 'recovered'), 'utf8'), 'verified\n');
});

test('post-baseline interruption recovers the original closure', (t) => {
  const f = fixture(t), anchor = prepare(f);
  let calls = 0;
  const verify = (records) => { f.verify(records); if (++calls === 3) throw new Error('synthetic post-baseline failure'); };
  assert.throws(() => apply({ ...f, anchor, verify }), /post-baseline failure/);
  assert.notEqual(fs.readFileSync(f.baseline, 'utf8'), JSON.stringify(f.records));
  assert.equal(recover({ ...f, anchor }), 'recovered');
  assert.equal(fs.readFileSync(f.baseline, 'utf8'), JSON.stringify(f.records));
  assert.equal(fs.readFileSync(path.join(f.directory, names[1]), 'utf8'), 'old-' + names[1]);
});

test('recovery refuses unknown file state and leaves it untouched', (t) => {
  const f = fixture(t), anchor = prepare(f);
  assert.throws(() => apply({ ...f, anchor, afterReplace: () => { throw new Error('interrupted'); } }), /interrupted/);
  fs.writeFileSync(path.join(f.directory, names[0]), 'foreign');
  assert.throws(() => recover({ ...f, anchor }), /Unknown program state/);
  assert.equal(fs.readFileSync(path.join(f.directory, names[0]), 'utf8'), 'foreign');
  assert.equal(fs.existsSync(path.join(f.journal, 'recovered')), false);
});

test('tampered staged bytes or anchor refuse before replacement', (t) => {
  const f = fixture(t), anchor = prepare(f);
  fs.writeFileSync(path.join(f.journal, 'new.' + names[0]), 'foreign');
  assert.throws(() => apply({ ...f, anchor }), /program mismatch/);
  assert.equal(fs.readFileSync(path.join(f.directory, names[0]), 'utf8'), 'old-' + names[0]);
  assert.throws(() => apply({ ...f, anchor: '0'.repeat(64) }), /anchor mismatch/);
});

test('rejects non-program paths and an unsafe boundary before creating journal', (t) => {
  const f = fixture(t);
  assert.throws(() => prepare({ ...f, boundary: () => { throw new Error('unlocked'); } }), /unlocked/);
  assert.equal(fs.existsSync(f.journal), false);
  assert.throws(() => prepare({ ...f, replacements: { 'writer.lock': Buffer.from('bad') }, expectedHashes: { 'writer.lock': hash('bad') } }), /Invalid authenticated replacements/);
  assert.equal(fs.existsSync(f.journal), false);
});

test('separately pinned recovery helper outside the runtime inventory is upgraded and verified', (t) => {
  const f = fixture(t), name = 'production-source-install-recovery.py';
  fs.writeFileSync(path.join(f.directory, name), 'old-helper', { mode: 0o600 });
  const options = { ...f, replacements: { ...f.replacements, [name]: Buffer.from('new-helper') },
    expectedHashes: { ...f.expectedHashes, [name]: hash('new-helper') }, expectedUnmeasured: { [name]: hash('old-helper') } };
  assert.throws(() => prepare({ ...options, expectedUnmeasured: {} }), /unmeasured program anchors/);
  assert.throws(() => prepare({ ...options, expectedUnmeasured: { [name]: hash('foreign') } }), /differs from baseline/);
  const anchor = prepare(options);
  assert.equal(apply({ ...options, anchor }), 'upgraded');
  assert.equal(verifyComplete({ ...options, anchor }), 'verified');
  fs.writeFileSync(path.join(f.directory, name), 'foreign');
  assert.throws(() => verifyComplete({ ...options, anchor }), /Completed program mismatch/);
});

test('separately pinned recovery helper is restored after interruption', (t) => {
  const f = fixture(t), name = 'production-source-install-recovery.py';
  fs.writeFileSync(path.join(f.directory, name), 'old-helper', { mode: 0o600 });
  const options = { ...f, replacements: { ...f.replacements, [name]: Buffer.from('new-helper') },
    expectedHashes: { ...f.expectedHashes, [name]: hash('new-helper') }, expectedUnmeasured: { [name]: hash('old-helper') } };
  const anchor = prepare(options);
  assert.throws(() => apply({ ...options, anchor, afterReplace: (index) => { if (index === 2) throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(recover({ ...options, anchor }), 'recovered');
  assert.equal(fs.readFileSync(path.join(f.directory, name), 'utf8'), 'old-helper');
});

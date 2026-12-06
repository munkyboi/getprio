'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepare: prepareGuarded, recover } = require('./fixtures/production-deploy-recovery.cjs');
const { createHash } = require('node:crypto');
const prepare = (root, entries) => {
  const pinned = entries.map((entry) => { const p=path.join(root,entry.staged); return {...entry,expected:{sha:createHash('sha256').update(fs.readFileSync(p)).digest('hex'),mode:fs.statSync(p).mode & 0o777}}; });
  return prepareGuarded(root, pinned, createHash('sha256').update(JSON.stringify(pinned)).digest('hex'));
};
function fixture() {
  const dir = fs.mkdtempSync('/tmp/getprio-static-recovery-fixture-');
  fs.mkdirSync(path.join(dir, 'live')); fs.mkdirSync(path.join(dir, 'stage'));
  fs.writeFileSync(path.join(dir, 'live/index.html'), 'old', { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'stage/index.html'), 'new', { mode: 0o644 });
  return dir;
}
test('restores overwritten index only with matching external anchor', () => {
  const dir = fixture();
  try { const anchor = prepare(dir, [{ target: 'live/index.html', staged: 'stage/index.html' }]); fs.writeFileSync(path.join(dir, 'live/index.html'), 'new'); assert.throws(() => recover(dir, '0'.repeat(64))); recover(dir, anchor); assert.equal(fs.readFileSync(path.join(dir, 'live/index.html'), 'utf8'), 'old'); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('refuses unrelated live drift and leaves it untouched', () => {
  const dir = fixture();
  try { const anchor = prepare(dir, [{ target: 'live/index.html', staged: 'stage/index.html' }]); fs.writeFileSync(path.join(dir, 'live/index.html'), 'other'); assert.throws(() => recover(dir, anchor)); assert.equal(fs.readFileSync(path.join(dir, 'live/index.html'), 'utf8'), 'other'); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('partial recovery can be retried after interruption', () => {
  const dir = fixture();
  try {
    fs.writeFileSync(path.join(dir, 'live/second.html'), 'old2');
    fs.writeFileSync(path.join(dir, 'stage/second.html'), 'new2');
    const anchor = prepare(dir, [{ target: 'live/index.html', staged: 'stage/index.html' }, { target: 'live/second.html', staged: 'stage/second.html' }]);
    fs.writeFileSync(path.join(dir, 'live/index.html'), 'new'); fs.writeFileSync(path.join(dir, 'live/second.html'), 'new2');
    assert.throws(() => recover(dir, anchor, { afterRestore(i) { if (i === 0) throw new Error('interrupted'); } }));
    recover(dir, anchor);
    assert.equal(fs.readFileSync(path.join(dir, 'live/index.html'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(dir, 'live/second.html'), 'utf8'), 'old2');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('duplicate targets are rejected before state is created', () => {
  const dir = fixture();
  try { const entry = { target: 'live/index.html', staged: 'stage/index.html' }; assert.throws(() => prepare(dir, [entry, entry])); assert.equal(fs.existsSync(path.join(dir, 'state')), false); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('retries a complete recovery temporary and rejects a corrupt one', () => {
  const dir = fixture();
  try {
    const anchor=prepare(dir,[{target:'live/index.html',staged:'stage/index.html'}]);
    fs.writeFileSync(path.join(dir,'live/index.html'),'new');
    const tmp=path.join(dir,'live/index.html.fixture-recovery');
    fs.writeFileSync(tmp,'corrupt',{mode:0o644});
    assert.throws(()=>recover(dir,anchor)); assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'new');
    fs.writeFileSync(tmp,'old'); recover(dir,anchor); assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'old');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('rejects missing stage inventory and wrong independent inventory anchor', () => {
  const dir=fixture();
  try {
    fs.writeFileSync(path.join(dir,'stage/unlisted.js'),'extra');
    const entries=[{target:'live/index.html',staged:'stage/index.html'}];
    assert.throws(()=>prepare(dir,entries),/Incomplete staged inventory/);
    assert.throws(()=>prepareGuarded(dir,entries,'0'.repeat(64)),/Inventory anchor mismatch/);
    assert.equal(fs.existsSync(path.join(dir,'state')),false);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('rejects insecure backup directory before recovery', () => {
  const dir=fixture();
  try {
    const anchor=prepare(dir,[{target:'live/index.html',staged:'stage/index.html'}]);
    fs.chmodSync(path.join(dir,'state'),0o755);
    assert.throws(()=>recover(dir,anchor),/Unsafe private directory/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('interrupted preparation holds and preserves both state and live data', () => {
  const dir=fixture();
  try {
    fs.mkdirSync(path.join(dir,'state'),{mode:0o700}); fs.writeFileSync(path.join(dir,'state/0.before'),'old');
    assert.throws(()=>prepare(dir,[{target:'live/index.html',staged:'stage/index.html'}]),/interrupted preparation/);
    assert.equal(fs.readFileSync(path.join(dir,'state/0.before'),'utf8'),'old');
    assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'old');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('pinned stage bytes and mode are verified before backup', () => {
  const dir=fixture();
  try {
    const staged=path.join(dir,'stage/index.html');
    const expected={sha:createHash('sha256').update(fs.readFileSync(staged)).digest('hex'),mode:fs.statSync(staged).mode & 0o777};
    const entries=[{target:'live/index.html',staged:'stage/index.html',expected}];
    const anchor=createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    fs.writeFileSync(staged,'tampered');
    assert.throws(()=>prepareGuarded(dir,entries,anchor),/Staged artifact/);
    fs.writeFileSync(staged,'new'); fs.chmodSync(staged,0o600);
    assert.throws(()=>prepareGuarded(dir,entries,anchor),/Staged artifact/);
    assert.equal(fs.existsSync(path.join(dir,'state')),false);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('publication uses captured anchored bytes even if stage changes after capture', () => {
  const { publish } = require('./fixtures/production-deploy-recovery.cjs');
  const dir=fixture();
  try {
    const staged=path.join(dir,'stage/index.html');
    const entries=[{target:'live/index.html',staged:'stage/index.html',expected:{sha:createHash('sha256').update('new').digest('hex'),mode:0o644}}];
    const inventory=createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    const manifest=prepareGuarded(dir,entries,inventory);
    publish(dir,entries,inventory,manifest,{afterCapture(){fs.writeFileSync(staged,'tampered');}});
    assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'new');
    recover(dir,manifest); assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'old');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('publication refuses tampered stage before touching live files', () => {
  const { publish } = require('./fixtures/production-deploy-recovery.cjs'); const dir=fixture();
  try {
    const staged=path.join(dir,'stage/index.html');
    const entries=[{target:'live/index.html',staged:'stage/index.html',expected:{sha:createHash('sha256').update('new').digest('hex'),mode:0o644}}];
    const inventory=createHash('sha256').update(JSON.stringify(entries)).digest('hex'); const manifest=prepareGuarded(dir,entries,inventory);
    fs.writeFileSync(staged,'tampered'); assert.throws(()=>publish(dir,entries,inventory,manifest),/artifact mismatch/);
    assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'old');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('cooperating writer is excluded and post-capture live drift is refused', () => {
  const { publish }=require('./fixtures/production-deploy-recovery.cjs'); const dir=fixture();
  try {
    const entries=[{target:'live/index.html',staged:'stage/index.html',expected:{sha:createHash('sha256').update('new').digest('hex'),mode:0o644}}];
    const inventory=createHash('sha256').update(JSON.stringify(entries)).digest('hex'); const manifest=prepareGuarded(dir,entries,inventory);
    assert.throws(()=>publish(dir,entries,inventory,manifest,{afterCapture(){assert.throws(()=>publish(dir,entries,inventory,manifest),/lock/);fs.writeFileSync(path.join(dir,'live/index.html'),'foreign');}}),/Target drift/);
    assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'foreign');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('stale writer lock stops all work without modifying live data', () => {
  const dir=fixture();
  try { fs.mkdirSync(path.join(dir,'.fixture-writer-lock')); assert.throws(()=>prepare(dir,[{target:'live/index.html',staged:'stage/index.html'}]),/stale/); assert.equal(fs.readFileSync(path.join(dir,'live/index.html'),'utf8'),'old'); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

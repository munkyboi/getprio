'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { measureSourceTree } = require('../src/services/releaseSourceTreeMeasurement');

test('source tree digest changes for bytes, names and file modes', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'getprio-source-tree-')));
  try {
    const file = path.join(root, 'a.js');
    fs.writeFileSync(file, 'first');
    const baseline = measureSourceTree(root);
    assert.equal(baseline.files, 1);
    assert.deepEqual(measureSourceTree(root), baseline);
    fs.writeFileSync(file, 'second');
    assert.notEqual(measureSourceTree(root).digest, baseline.digest);
    fs.writeFileSync(file, 'first');
    fs.chmodSync(file, 0o755);
    assert.notEqual(measureSourceTree(root).digest, baseline.digest);
    fs.chmodSync(file, 0o644);
    fs.renameSync(file, path.join(root, 'b.js'));
    assert.notEqual(measureSourceTree(root).digest, baseline.digest);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rejects symlinks and noncanonical roots', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'getprio-source-tree-')));
  try {
    fs.writeFileSync(path.join(root, 'a'), 'safe');
    fs.symlinkSync('a', path.join(root, 'link'));
    assert.throws(() => measureSourceTree(root), /symlink/);
    assert.throws(() => measureSourceTree(`${root}/.`), /canonical/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rejects filenames that are not valid UTF-8', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'getprio-source-tree-')));
  try {
    const invalid = Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]);
    try { fs.writeFileSync(invalid, 'x'); } catch (error) {
      if ((error.code === 'EILSEQ' || error.code === 'EINVAL') && process.env.REQUIRE_INVALID_UTF8_FIXTURE !== '1') return t.skip('filesystem rejects invalid filename bytes');
      throw error;
    }
    assert.throws(() => measureSourceTree(root), /invalid source filename/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

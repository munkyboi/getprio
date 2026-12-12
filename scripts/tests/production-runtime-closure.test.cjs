'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const closure = require('../production-runtime-closure.cjs');

test('detects file content, mode and membership changes', () => {
  // Parent directories are checked as root-owned in production; use a fixture
  // under the current user home so this test needs no privileged paths.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.homedir()), 'closure-fixture-'));
  try {
    const dir = path.join(root, 'modules'); fs.mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, 'entry.js'); fs.writeFileSync(file, 'first', { mode: 0o600 });
    const initial = closure.inventory([dir], process.geteuid());
    assert.equal(closure.assertMatches([dir], initial, process.geteuid()), 'verified');
    assert.throws(() => closure.inventory([dir], process.geteuid() + 1), /Unsafe/);
    fs.writeFileSync(file, 'other'); assert.throws(() => closure.assertMatches([dir], initial, process.geteuid()), /differs/);
    fs.writeFileSync(file, 'first'); fs.chmodSync(file, 0o644); assert.throws(() => closure.assertMatches([dir], initial, process.geteuid()), /differs/);
    fs.chmodSync(file, 0o600); fs.symlinkSync('entry.js', path.join(dir, 'link'));
    const withLink = closure.inventory([dir], process.geteuid());
    assert.equal(closure.assertMatches([dir], withLink, process.geteuid()), 'verified');
    fs.unlinkSync(path.join(dir, 'link')); fs.symlinkSync(root, path.join(dir, 'link'));
    assert.throws(() => closure.inventory([dir], process.geteuid()), /Unsafe/);
    fs.unlinkSync(path.join(dir, 'link')); fs.chmodSync(file, 0o620); assert.throws(() => closure.inventory([dir], process.geteuid()), /Unsafe/);
    fs.chmodSync(file, 0o600); fs.linkSync(file, path.join(dir, 'hardlink')); assert.throws(() => closure.inventory([dir], process.geteuid()), /Unsafe/);
    fs.unlinkSync(path.join(dir, 'hardlink')); fs.chmodSync(dir, 0o720); assert.throws(() => closure.inventory([dir], process.geteuid()), /Unsafe/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('inventories an npm-style executable link and target together', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.homedir()), 'closure-npm-'));
  try {
    const modules = path.join(root, 'node_modules');
    fs.mkdirSync(path.join(modules, '.bin'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(modules, 'tsx'), { mode: 0o700 });
    fs.writeFileSync(path.join(modules, 'tsx', 'cli.mjs'), 'fixture', { mode: 0o600 });
    fs.symlinkSync('../tsx/cli.mjs', path.join(modules, '.bin', 'tsx'));
    const entries = closure.inventory([modules], process.geteuid());
    assert(entries.some((entry) => entry.type === 'link' && entry.target === '../tsx/cli.mjs'));
    assert(entries.some((entry) => entry.type === 'file' && entry.path.endsWith('/tsx/cli.mjs')));
    const other = path.join(root, 'workspace'); fs.mkdirSync(other, { mode: 0o700 });
    fs.writeFileSync(path.join(other, 'index.js'), 'fixture', { mode: 0o600 });
    fs.symlinkSync(path.join(other, 'index.js'), path.join(modules, 'workspace'));
    assert(closure.inventory([modules, other], process.geteuid()).some((entry) => entry.path.endsWith('/node_modules/workspace')));
    fs.symlinkSync(path.join(other, 'index.js'), path.join(root, 'outside-link'));
    fs.symlinkSync(path.join(root, 'outside-link'), path.join(modules, 'escape-return'));
    assert.throws(() => closure.inventory([modules, other], process.geteuid()), /Unsafe/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

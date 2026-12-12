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
    fs.chmodSync(file, 0o600); fs.linkSync(file, path.join(dir, 'hardlink'));
    const originalRead = fs.readFileSync, device = closure.mountDevice(fs.statSync(file, { bigint: true }).dev);
    const line = `1 0 ${device} / / rw - ext4 /dev/root rw\n`;
    try {
      fs.readFileSync = (item, ...rest) => item === '/proc/self/mountinfo' ? line : originalRead(item, ...rest);
      const linked = closure.inventory([dir], process.geteuid());
      assert.equal(linked.filter((entry) => entry.type === 'file' && entry.links === 2).length, 2);
      assert.equal(closure.assertMatches([dir], linked, process.geteuid()), 'verified');
      fs.readFileSync = (item, ...rest) => item === '/proc/self/mountinfo' ? line + line : originalRead(item, ...rest);
      assert.throws(() => closure.inventory([dir], process.geteuid()), /hardlink topology/);
      let calls = 0;
      fs.readFileSync = (item, ...rest) => item === '/proc/self/mountinfo' ? (++calls === 1 ? line : line + line) : originalRead(item, ...rest);
      assert.throws(() => closure.inventory([dir], process.geteuid()), /topology changed/);
    } finally { fs.readFileSync = originalRead; }
    fs.unlinkSync(path.join(dir, 'hardlink')); fs.chmodSync(dir, 0o720); assert.throws(() => closure.inventory([dir], process.geteuid()), /Unsafe/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rejects unrepresented hardlink names and malformed mountinfo', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.homedir()), 'closure-hardlink-'));
  try {
    const dir = path.join(root, 'modules'); fs.mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, 'binary'); fs.writeFileSync(file, 'fixture', { mode: 0o600 });
    fs.linkSync(file, path.join(root, 'outside'));
    const originalRead = fs.readFileSync, device = closure.mountDevice(fs.statSync(file, { bigint: true }).dev);
    const line = `1 0 ${device} / / rw - ext4 /dev/root rw\n`;
    try {
      fs.readFileSync = (item, ...rest) => item === '/proc/self/mountinfo' ? line : originalRead(item, ...rest);
      assert.throws(() => closure.inventory([dir], process.geteuid()), /hardlink topology/);
      fs.readFileSync = (item, ...rest) => item === '/proc/self/mountinfo' ? 'invalid\n' : originalRead(item, ...rest);
      assert.throws(() => closure.inventory([dir], process.geteuid()), /Mount topology unavailable/);
    } finally { fs.readFileSync = originalRead; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('records an approved workspace link without reading its configuration', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.homedir()), 'closure-workspace-'));
  try {
    const modules = path.join(root, 'node_modules'), workspace = path.join(root, 'backend');
    fs.mkdirSync(modules, { mode: 0o700 }); fs.mkdirSync(workspace, { mode: 0o700 });
    const config = path.join(workspace, '.env'); fs.writeFileSync(config, 'private-fixture', { mode: 0o600 });
    const code = path.join(workspace, 'index.js'); fs.writeFileSync(code, 'old-code', { mode: 0o600 });
    fs.symlinkSync('../backend', path.join(modules, 'backend'));
    assert.throws(() => closure.inventory([modules], process.geteuid()), /Unsafe/);
    const result = closure.inventory([modules], process.geteuid(), [workspace]);
    assert(result.some((entry) => entry.type === 'workspace' && entry.path === workspace));
    assert(result.some((entry) => entry.type === 'link' && entry.target === '../backend'));
    assert(!JSON.stringify(result).includes('private-fixture'));
    assert(!result.some((entry) => entry.path === config));
    fs.writeFileSync(config, 'changed');
    assert.equal(closure.assertMatches([modules], result, process.geteuid(), [workspace]), 'verified');
    fs.writeFileSync(code, 'changed-code');
    assert.equal(closure.assertMatches([modules], result, process.geteuid(), [workspace]), 'verified');
    const withCode = closure.inventory([modules, code], process.geteuid(), [workspace]);
    fs.writeFileSync(code, 'new-code');
    assert.throws(() => closure.assertMatches([modules, code], withCode, process.geteuid(), [workspace]), /differs/);
    fs.symlinkSync('../backend/.env', path.join(modules, 'bad'));
    assert.throws(() => closure.inventory([modules], process.geteuid(), [workspace]), /Unsafe/);
    fs.unlinkSync(path.join(modules, 'bad'));
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside, { mode: 0o700 });
    fs.mkdirSync(path.join(outside, 'sub'), { mode: 0o700 });
    fs.symlinkSync(workspace, path.join(outside, 'backend'));
    fs.symlinkSync(path.join(outside, 'sub'), path.join(root, 'external'));
    fs.symlinkSync(root + '/external/../backend', path.join(modules, 'bad'));
    assert.throws(() => closure.inventory([modules], process.geteuid(), [workspace]), /Unsafe/);
    fs.unlinkSync(path.join(modules, 'bad'));
    fs.mkdirSync(path.join(workspace, 'sub'), { mode: 0o700 }); fs.chmodSync(path.join(workspace, 'sub'), 0o777);
    fs.symlinkSync('../backend/sub/..', path.join(modules, 'bad'));
    assert.throws(() => closure.inventory([modules], process.geteuid(), [workspace]), /Unsafe/);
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

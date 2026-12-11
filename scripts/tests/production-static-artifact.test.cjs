'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { digestStage, requireSiteKey } = require('../production-static-artifact.cjs');
const surfaces = ['frontend', 'customer', 'vendor', 'platform', 'developer'];

test('requires a nonempty Turnstile site key before building', () => {
  assert.throws(() => requireSiteKey(''), /unavailable/);
  assert.throws(() => requireSiteKey('  '), /unavailable/);
  assert.doesNotThrow(() => requireSiteKey('synthetic-site-key'));
});

test('digest covers every surface and rejects unexpected or unsafe files', () => {
  const stage = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'getprio-artifact-'));
  try {
    for (const surface of surfaces) { fs.mkdirSync(path.join(stage, surface)); fs.writeFileSync(path.join(stage, surface, 'index.html'), surface, { mode: 0o644 }); }
    const first = digestStage(stage, 'a'.repeat(40));
    fs.writeFileSync(path.join(stage, 'customer/index.html'), 'changed');
    assert.notEqual(digestStage(stage, 'a'.repeat(40)), first);
    fs.symlinkSync('/etc/passwd', path.join(stage, 'vendor/unsafe'));
    assert.throws(() => digestStage(stage, 'a'.repeat(40)));
    fs.unlinkSync(path.join(stage, 'vendor/unsafe'));
    const fd = fs.openSync(path.join(stage, 'developer/oversize'), 'w', 0o644);
    fs.ftruncateSync(fd, 128 * 1024 * 1024 + 1); fs.closeSync(fd);
    assert.throws(() => digestStage(stage, 'a'.repeat(40)), /Unsafe file/);
    assert.throws(() => digestStage(stage, 'not-a-sha'));
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
});

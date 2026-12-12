'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readBaseline, buildRequest } = require('../production-release-entrypoint.cjs');
const baseline = { clusterId: '123', databaseId: '456', roleId: '789' };
const inputs = () => ({ id: 'a'.repeat(24), target: 'b'.repeat(40), old: 'c'.repeat(40), digest: 'd'.repeat(64), lockFd: 5,
  current: { DATABASE_URL: 'postgresql://fixture@127.0.0.1:5432/db', DATABASE_SSL: 'false' }, inherited: {}, parse: () => ({}), baseline });

test('constructs fixed paths and derives database from host configuration', () => {
  const request = buildRequest(inputs());
  assert.equal(request.context.root, '/var/www/getprio');
  assert.equal(request.schemaRequest.database.url, 'postgresql://fixture@127.0.0.1:5432/db');
  assert.deepEqual(request.schemaRequest.expected, baseline);
  assert.equal(request.candidateRoot, request.context.root);
  for (const [key, value] of [['id', '../bad'], ['target', 'bad'], ['digest', 'bad'], ['lockFd', 2], ['baseline', { ...baseline, roleId: '0' }]]) {
    assert.throws(() => buildRequest({ ...inputs(), [key]: value }), /Invalid/);
  }
});

test('baseline must be a private regular file with exact decimal identities', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'release-baseline-'));
  try {
    const file = path.join(dir, 'baseline'); fs.writeFileSync(file, JSON.stringify(baseline), { mode: 0o600 });
    assert.deepEqual(readBaseline(file, process.geteuid()), baseline);
    fs.chmodSync(file, 0o644); assert.throws(() => readBaseline(file, process.geteuid()), /Unsafe/);
    fs.chmodSync(file, 0o600); fs.writeFileSync(file, '{"clusterId":"123","databaseId":"456","roleId":"789","extra":1}');
    assert.throws(() => readBaseline(file, process.geteuid()), /Invalid/);
    fs.writeFileSync(file, '{"clusterId":"123","clusterId":"123","databaseId":"456","roleId":"789"}');
    assert.throws(() => readBaseline(file, process.geteuid()), /Invalid/);
    const link = path.join(dir, 'link'); fs.symlinkSync(file, link); assert.throws(() => readBaseline(link, process.geteuid()));
    fs.chmodSync(dir, 0o755); assert.throws(() => readBaseline(file, process.geteuid()), /directory/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

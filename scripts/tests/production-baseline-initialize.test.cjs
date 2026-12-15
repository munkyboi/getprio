'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { initialize } = require('../production-baseline-initialize.cjs');
const identity = { clusterId: '123', databaseId: '456', roleId: '789' };
function fixture() {
  const calls = []; let snapshots = [[{ path: 'a', sha256: 'x' }], [{ path: 'a', sha256: 'x' }]];
  return { calls, deps: { verifyBoundary: (fd) => { assert.equal(fd, 7); calls.push('lock'); }, inventory: () => { calls.push('inventory'); return snapshots.shift(); }, database: async () => { calls.push('database'); return identity; }, write: (name) => calls.push(name) }, change: () => { snapshots[1] = []; } };
}
test('initializes only after matching runtime measurements and database identity', async () => {
  const f = fixture(); await initialize(7, f.deps);
  assert.deepEqual(f.calls, ['lock', 'inventory', 'database', 'lock', 'inventory', 'production-runtime-baseline.json', 'lock', 'production-database-baseline.json', 'lock']);
});
test('runtime drift or database failure writes no baseline', async () => {
  const f = fixture(); f.change(); await assert.rejects(initialize(7, f.deps), /Runtime changed/); assert.equal(f.calls.some((x) => x.endsWith('.json')), false);
  const g = fixture(); g.deps.database = async () => { throw new Error('identity mismatch'); }; await assert.rejects(initialize(7, g.deps), /identity mismatch/); assert.equal(g.calls.some((x) => x.endsWith('.json')), false);
});
test('partial baseline write fails without attempting the second baseline', async () => {
  const f = fixture(); f.deps.write = (name) => { f.calls.push(name); throw new Error('write failed'); }; await assert.rejects(initialize(7, f.deps), /write failed/); assert.equal(f.calls.includes('production-database-baseline.json'), false);
});
test('every lock failure stops subsequent writes', async () => {
  for (let failed = 1; failed <= 4; failed++) {
    const f = fixture(); let seen = 0;
    f.deps.verifyBoundary = () => { if (++seen === failed) throw new Error('lock failed'); };
    await assert.rejects(initialize(7, f.deps), /lock failed/);
    assert.equal(f.calls.filter((x) => x.endsWith('.json')).length, Math.max(0, failed - 2));
  }
});
test('existing baseline is accepted only if private and byte-identical', { skip: process.platform !== 'linux' }, () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { writeOrVerify } = require('../production-baseline-initialize.cjs');
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'baseline-')); fs.chmodSync(dir, 0o700);
  try {
    writeOrVerify(dir, 'baseline', '{"x":1}', process.geteuid());
    writeOrVerify(dir, 'baseline', '{"x":1}', process.geteuid());
    assert.throws(() => writeOrVerify(dir, 'baseline', '{"x":2}', process.geteuid()), /differs/);
    fs.chmodSync(path.join(dir, 'baseline'), 0o644);
    assert.throws(() => writeOrVerify(dir, 'baseline', '{"x":1}', process.geteuid()), /differs/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('database URL cannot override its local endpoint via parameters', () => {
  const { validateDatabaseUrl } = require('../production-baseline-initialize.cjs');
  validateDatabaseUrl('postgresql://user:password@127.0.0.1:5432/fixture');
  for (const url of ['postgresql://user@127.0.0.1/fixture?host=remote', 'postgresql://user@127.0.0.1/fixture?port=9999', 'postgresql://user@remote/fixture', 'postgresql://user@localhost/fixture#fragment']) assert.throws(() => validateDatabaseUrl(url), /Local database required/);
});

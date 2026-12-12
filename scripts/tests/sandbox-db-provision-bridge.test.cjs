'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyBoundary, listenerOwned } = require('../sandbox-db-provision-bridge.cjs');

function fixture() {
  return { uid: 0, directory: { uid: 0, mode: 0o700, isDirectory: () => true, isSymbolicLink: () => false },
    selfNamespace: 'net:[123]', initNamespace: 'net:[1]', dbNamespace: 'net:[123]' };
}
test('requires root-only directory and the isolated database namespace', () => {
  assert.doesNotThrow(() => verifyBoundary(fixture()));
  for (const change of [
    x => { x.uid = 1000; }, x => { x.directory.uid = 1000; }, x => { x.directory.mode = 0o755; },
    x => { x.directory.isSymbolicLink = () => true; }, x => { x.selfNamespace = x.initNamespace; },
    x => { x.dbNamespace = 'net:[456]'; }, x => { x.selfNamespace = 'invalid'; },
  ]) {
    const x = fixture(); change(x); assert.throws(() => verifyBoundary(x));
  }
});
test('requires exactly one sandbox loopback listener held by the database process', () => {
  const row = '  0: 0100007F:D888 00000000:0000 0A 00000000:00000000 00:00000000 00000000 201 0 12345';
  const table = `header\n${row}\n`;
  assert.equal(listenerOwned(table, ['socket:[12345]']), true);
  assert.equal(listenerOwned(table, ['socket:[999]']), false);
  assert.equal(listenerOwned(`${table}${row}\n`, ['socket:[12345]']), false);
  assert.equal(listenerOwned(table.replace('0100007F:D888', '00000000:D888'), ['socket:[12345]']), false);
});

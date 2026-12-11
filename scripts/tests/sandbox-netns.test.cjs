'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNamespace, verifyNamespace } = require('../sandbox-netns.cjs');
const name = 'getprio-sandbox-test-0123456789abcdef';

test('creates only a fresh namespace and verifies loopback with no routes', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args.includes('show') && args.includes('link')) return '[{"ifname":"lo","flags":["UP"]}]';
    if (args.includes('route')) return '[]';
    if (args.includes('rule')) return JSON.stringify(args.includes('-4') ? [
      { priority: 0, src: 'all', table: 'local' }, { priority: 32766, src: 'all', table: 'main' }, { priority: 32767, src: 'all', table: 'default' }
    ] : [{ priority: 0, src: 'all', table: 'local' }, { priority: 32766, src: 'all', table: 'main' }]);
    return '';
  };
  assert.equal(createNamespace(name, run), true);
  assert.deepEqual(calls[0], ['netns', 'add', name]);
  assert.deepEqual(calls[1], ['-n', name, 'link', 'set', 'lo', 'up']);
  assert.equal(calls.filter((args) => args.includes('route')).length, 2);
});

test('rejects existing names, extra interfaces, routes, and unsafe namespace names', () => {
  let calls = 0;
  assert.throws(() => createNamespace(name, () => { calls += 1; throw new Error('exists'); }));
  assert.equal(calls, 1);
  assert.throws(() => createNamespace('../production', () => ''));
  assert.throws(() => verifyNamespace(name, () => '[{"ifname":"lo","flags":["UP"]},{"ifname":"eth0"}]'));
  assert.throws(() => verifyNamespace(name, (args) => args.includes('link') ? '[{"ifname":"lo","flags":["UP"]}]' : '[{"dst":"default"}]'));
  assert.throws(() => verifyNamespace(name, (args) => args.includes('link') ? '[{"ifname":"lo","flags":["UP"]}]' : args.includes('route') ? '[]' : '[{"priority":100,"src":"all","table":"123"}]'));
  assert.throws(() => verifyNamespace(name, () => '{}'));
});

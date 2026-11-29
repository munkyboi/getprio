require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {queueIntakeMode, resourceQueueBlockReason} = require('../src/vendor/queueIntakeMode.ts');

const base = {
  optedIn: true,
  tenantSlug: 'main',
  locationSlug: 'main',
  entitlementTenantSlug: 'main',
  loaded: true,
  entitlements: {queueSystemAccess: true},
  queueType: {scope: {tenantSlug: 'main', locationSlug: 'main'}, type: 'resource', capabilities: {simple: true, resource: true, workflow: true}},
  setup: {scope: 'main:main', ready: true},
};

test('blocked resource intake reports the actual gate without changing selected queue type', () => {
  for (const [change, reason] of [
    [{optedIn: false}, 'preview'],
    [{setup: {scope: 'main:main', ready: false}}, 'setup'],
    [{queueType: {...base.queueType, capabilities: {...base.queueType.capabilities, resource: false}}}, 'capability'],
  ]) {
    const input = {...base, ...change};
    assert.equal(queueIntakeMode(input), 'blocked');
    assert.equal(resourceQueueBlockReason(input), reason);
  }
  assert.equal(resourceQueueBlockReason(base), null);
  assert.equal(resourceQueueBlockReason({...base, queueType: {...base.queueType, type: 'simple'}}), null);
  assert.equal(resourceQueueBlockReason({...base, queueType: {...base.queueType, type: 'workflow'}}), null);
  assert.equal(resourceQueueBlockReason({...base, queueType: {...base.queueType, scope: {...base.queueType.scope, locationSlug: 'other'}}}), null);
});

test('resource blocked dashboard does not fall through to generic call or legacy counter tickets', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/pages/VendorDashboardPage.tsx'), 'utf8');
  assert.match(source, /resourceBlockReason \? <p[^>]+role="status"[^>]*>Resource queue intake is unavailable/);
  assert.match(source, /: <VendorQueueCurrentActions\s+ticket=/);
  assert.match(source, /!resourceQueueEnabled && !resourceBlockReason && <CounterTickets/);
  assert.match(source, /resourceQueueOptIn \|\| queueTypeConfiguration\?\.type === "resource"/);
  assert.match(source, /managementOnly=\{!resourceQueueEnabled\}/);
});

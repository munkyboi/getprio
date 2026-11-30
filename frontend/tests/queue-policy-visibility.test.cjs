require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { canShowQueuePolicy } = require('../src/vendor/queuePolicyVisibility.ts');
const vendorDashboardSource = fs.readFileSync('src/pages/VendorDashboardPage.tsx', 'utf8');

test('resource-capable vendors can open queue policy without the local runtime preview opt-in', () => {
  const localRuntimePreviewEnabled = false;
  const resourceSetupAllowed = true;

  assert.equal(localRuntimePreviewEnabled, false);
  assert.equal(canShowQueuePolicy(resourceSetupAllowed, 'burgadol', 'main'), true);
});

test('queue policy remains hidden without resource setup permission or a complete location scope', () => {
  assert.equal(canShowQueuePolicy(false, 'burgadol', 'main'), false);
  assert.equal(canShowQueuePolicy(true, '', 'main'), false);
  assert.equal(canShowQueuePolicy(true, 'burgadol', ''), false);
});

test('queue policy trigger and panel share the plan-based visibility rule', () => {
  assert.match(vendorDashboardSource, /queuePolicyVisible\s*\?\s*<ConfigTabsTrigger[^>]*value="queue-policy"/u);
  assert.match(vendorDashboardSource, /queuePolicyVisible\s*\?\s*<ConfigTabsContent value="queue-policy"/u);
  assert.match(vendorDashboardSource, /const queuePolicyVisible = canShowQueuePolicy\(resourceSetupAllowed, selectedTenantSlug, selectedLocationSlug\)/u);
});

require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const React = require('react');
global.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { LocalResourceActivation, resourcePolicyBlockGuidance } = require('../src/vendor/LocalResourceActivation.tsx');
const { scopedPolicyReviewTarget, policyReviewDisposition, policyReviewLocation, policyReviewTargetFromNavigation, withoutPolicyReviewTarget } = require('../src/vendor/QueueServicePolicyEditor.tsx');

const base = {
  version: 'configuration-1', trackingAvailable: false,
  pools: [{ id: 'pool-1', name: 'Shared chairs', archived_at: null, tracking_enabled: false }],
  requirements: [], services: [{ id: 'service-1', name: 'Hair service' }],
};
const props = { poolId: 'pool-1', tenant: 'business-a', location: 'branch-a', token: 'session', disabled: false,
  onBusy() {}, onChanged() {}, onRefresh() {}, onReviewQueuePolicy() {} };
function blocked(diagnostic) {
  return { ...base, resourceActivation: { capability: 'vendor-resource-activation-v1', available: true,
    pools: [{ poolId: 'pool-1', poolRevision: 'revision-1', status: 'blocked',
      blockReason: { code: 'SERVICE_POLICY_SETUP_REQUIRED', message: 'Save an explicit service policy.', ...(diagnostic ? { diagnostic } : {}) } }] } };
}

test('blocked tracking names the diagnosed service and shows a separate policy review action', () => {
  const configuration = blocked({ reasonCode: 'SERVICE_POLICY_NOT_CONFIGURED', serviceId: 'service-1', serviceName: 'Hair service' });
  const html = renderToStaticMarkup(React.createElement(LocalResourceActivation, { ...props, configuration }));
  assert.match(html, /Hair service:<\/strong> An explicit queue policy has not been saved/);
  assert.match(html, /Review Hair service queue policy/);
  assert.match(html, /Enable tracking for Shared chairs/);
  assert.match(html, /disabled=""/);
  assert.equal((html.match(/Review Hair service queue policy/g) || []).length, 1);
});

test('missing diagnostic keeps the original blocker without guessing a service or showing a dead action', () => {
  const html = renderToStaticMarkup(React.createElement(LocalResourceActivation, { ...props, configuration: blocked(null) }));
  assert.match(html, /Save an explicit service policy/);
  assert.doesNotMatch(html, /Review .* queue policy/);
  assert.match(html, /disabled=""/);
});

test('policy review requires an available navigation callback and never enables tracking', () => {
  const configuration = blocked({ reasonCode: 'SERVICE_POLICY_NOT_CONFIGURED', serviceId: 'service-1', serviceName: 'Hair service' });
  const html = renderToStaticMarkup(React.createElement(LocalResourceActivation, { ...props, onReviewQueuePolicy: undefined, configuration }));
  assert.doesNotMatch(html, /Review Hair service queue policy/);
  assert.match(html, /Enable tracking for Shared chairs/);
  assert.match(html, /disabled=""/);
});

test('diagnostic guidance covers known setup causes with a safe unknown fallback', () => {
  assert.match(resourcePolicyBlockGuidance('NAMED_RESOURCES_UNAVAILABLE'), /named resources/);
  assert.match(resourcePolicyBlockGuidance('REQUIRED_EXTRA_DURATION_EXCEEDS_PARENT'), /duration policies/);
  assert.match(resourcePolicyBlockGuidance('RESOURCE_REQUIREMENT_INVALID'), /pool units/);
  assert.match(resourcePolicyBlockGuidance('FUTURE_REASON'), /queue policy and resource setup/);
});

test('one-shot policy target is bound to its business and location and waits for current data', () => {
  const target = { tenant: 'business-a', location: 'branch-a', serviceId: 'service-1', key: 'click-1' };
  assert.equal(scopedPolicyReviewTarget(target, 'business-b', 'branch-a'), null);
  assert.equal(scopedPolicyReviewTarget(target, 'business-a', 'branch-b'), null);
  assert.deepEqual(scopedPolicyReviewTarget(target, 'business-a', 'branch-a'), target);
  assert.equal(policyReviewDisposition(target, false, true, true, ['service-1']), 'waiting');
  assert.equal(policyReviewDisposition(target, true, false, true, ['service-1']), 'waiting');
  assert.equal(policyReviewDisposition(target, true, true, false, ['service-1']), 'denied');
  assert.equal(policyReviewDisposition(target, true, true, true, ['other-service']), 'missing');
  assert.equal(policyReviewDisposition(target, true, true, true, ['service-1']), 'open');
});

test('the route remount restores only a policy target bound to its query context', () => {
  const target = { tenant: 'business-a', location: 'branch-a', serviceId: 'service-1', key: 'click-2' };
  const state = { notice: 'preserve', policyReviewTarget: target };
  assert.deepEqual(policyReviewTargetFromNavigation(state, '?workspace=administration&business=business-a&location=branch-a'), target);
  assert.equal(policyReviewTargetFromNavigation(state, '?business=business-b&location=branch-a'), null);
  assert.equal(policyReviewTargetFromNavigation(state, '?business=business-a&location=branch-b'), null);
  assert.equal(policyReviewTargetFromNavigation({ policyReviewTarget: { ...target, serviceId: 7 } }, '?business=business-a&location=branch-a'), null);
  assert.deepEqual(withoutPolicyReviewTarget(state), { notice: 'preserve' });
  assert.equal(policyReviewLocation(target, 'business-a', [{ slug: 'main' }, { slug: 'branch-a' }], 'main'), 'branch-a');
  assert.equal(policyReviewLocation(target, 'business-b', [{ slug: 'main' }, { slug: 'branch-a' }], 'main'), 'main');
  assert.equal(policyReviewLocation(target, 'business-a', [{ slug: 'main' }], 'main'), 'main');
  assert.equal(policyReviewLocation(null, 'business-a', [{ slug: 'main' }], 'main'), 'main');
});

test('dashboard policy jump is inside the existing location leave guard', () => {
  const page = fs.readFileSync(require.resolve('../src/pages/VendorDashboardPage.tsx'), 'utf8');
  const handler = page.match(/function reviewLocationQueuePolicy\(serviceId: string\) \{\s*requestLocationLeave\(\(\) => \{([\s\S]*?)\}\);\s*\}/);
  assert.ok(handler, 'the review action must use the location leave guard');
  assert.match(page, /onReviewQueuePolicy=\{queuePolicyVisible \? reviewLocationQueuePolicy : undefined\}/);
  assert.match(handler[1], /setPolicyReviewTarget\(/);
  assert.match(handler[1], /setServicesTab\("queue-policy"\)/);
  assert.match(handler[1], /navigate\(workspacePath\("services", "administration"/);
  assert.match(handler[1], /state: \{ \.\.\.withoutPolicyReviewTarget\(location\.state\), policyReviewTarget: target \}/);
  assert.ok(handler[1].indexOf('setPolicyReviewTarget') < handler[1].indexOf('navigate'));
  assert.match(page, /useState<"catalog" \| "weekly" \| "exceptions" \| "queue-policy">\(\(\) => routedPolicyReviewTarget && currentSection === "services" \? "queue-policy" : "catalog"\)/);
  assert.match(page, /setSelectedLocationSlug\(policyReviewLocation\(routedPolicyReviewTarget, selectedTenantSlug, locationsResponse\.locations/);
});

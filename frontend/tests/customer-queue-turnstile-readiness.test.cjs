require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mountQueueJoinTurnstile } = require('../src/pages/JoinQueuePage.tsx');

class FakeScript extends EventTarget {
  constructor(remove) {
    super();
    this.remove = remove;
  }
}

function browserHarness(existingScript = false) {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimer = 1;
  let script = existingScript ? new FakeScript(() => { script = null; }) : null;
  const browser = {
    setInterval(callback, delay) { const id = nextTimer++; intervals.set(id, { callback, delay }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback, delay) { const id = nextTimer++; timeouts.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
  };
  const document = {
    querySelector() { return script; },
    createElement() { return new FakeScript(() => { script = null; }); },
    head: { appendChild(nextScript) { script = nextScript; } },
  };
  globalThis.window = browser;
  globalThis.document = document;
  return {
    browser,
    get script() { return script; },
    tickInterval() { for (const timer of [...intervals.values()]) timer.callback(); },
    fireTimeout(delay) {
      const match = [...timeouts.entries()].find(([, timer]) => timer.delay === delay);
      assert.ok(match, `expected a ${delay}ms timer`);
      timeouts.delete(match[0]);
      match[1].callback();
    },
    restore() { globalThis.window = previousWindow; globalThis.document = previousDocument; },
  };
}

function setup(harness, overrides = {}) {
  const tokens = [];
  let failures = 0;
  let expirations = 0;
  const widgetId = { current: null };
  const cleanup = mountQueueJoinTurnstile({
    siteKey: 'test-site-key',
    theme: 'dark',
    size: 'compact',
    container: () => ({}),
    widgetId,
    retry: false,
    onToken: (token) => tokens.push(token),
    onExpired: () => { expirations += 1; },
    onFailure: () => { failures += 1; },
    ...overrides,
  });
  return { cleanup, widgetId, tokens, get failures() { return failures; }, get expirations() { return expirations; } };
}

test('late Turnstile API on an already-loaded script still renders and accepts its token', () => {
  const harness = browserHarness(true);
  try {
    const result = setup(harness);
    let challenge;
    harness.browser.turnstile = {
      render(_container, options) { challenge = options; return 'widget-1'; },
      remove() {},
    };
    harness.tickInterval();
    assert.equal(challenge.appearance, 'always');
    assert.equal(challenge.theme, 'dark');
    assert.equal(challenge.size, 'compact');
    challenge.callback('verified-token');
    assert.deepEqual(result.tokens, ['verified-token']);
    assert.equal(result.failures, 0);
    result.cleanup();
  } finally { harness.restore(); }
});

test('missing container is retried after mount, and a completed widget is removed on cleanup', () => {
  const harness = browserHarness();
  try {
    let container = null;
    let renders = 0;
    let removals = 0;
    harness.browser.turnstile = {
      render() { renders += 1; return 'widget-2'; },
      remove() { removals += 1; },
    };
    const result = setup(harness, { container: () => container });
    assert.equal(renders, 0);
    container = {};
    harness.tickInterval();
    assert.equal(renders, 1);
    result.cleanup();
    assert.equal(removals, 1);
    assert.equal(result.widgetId.current, null);
  } finally { harness.restore(); }
});

test('script failure and timeout remain blocked, then retry loads a fresh challenge', () => {
  const harness = browserHarness();
  try {
    const first = setup(harness);
    const failedScript = harness.script;
    failedScript.dispatchEvent(new Event('error'));
    assert.equal(first.failures, 1);
    first.cleanup();
    let challenge;
    const second = setup(harness, { retry: true });
    assert.notEqual(harness.script, failedScript);
    harness.browser.turnstile = {
      render(_container, options) { challenge = options; return 'widget-3'; },
      remove() {},
    };
    harness.script.dispatchEvent(new Event('load'));
    challenge.callback('new-token');
    assert.deepEqual(second.tokens, ['new-token']);
    second.cleanup();

    delete harness.browser.turnstile;
    const stalled = setup(harness, { retry: true });
    harness.fireTimeout(15000);
    assert.equal(stalled.failures, 1);
    stalled.cleanup();
  } finally { harness.restore(); }
});

test('a widget that never completes times out and ignores a late token', () => {
  const harness = browserHarness();
  try {
    let challenge;
    harness.browser.turnstile = {
      render(_container, options) { challenge = options; return 'widget-4'; },
      remove() {},
    };
    const result = setup(harness);
    harness.fireTimeout(60000);
    assert.equal(result.failures, 1);
    challenge.callback('late-token');
    assert.deepEqual(result.tokens, []);
    result.cleanup();
  } finally { harness.restore(); }
});

test('an expired challenge ignores late tokens and a new widget can verify', () => {
  const harness = browserHarness();
  try {
    const widgets = [];
    harness.browser.turnstile = {
      render(_container, options) { widgets.push(options); return `widget-${widgets.length}`; },
      remove() {},
    };
    const first = setup(harness);
    widgets[0].callback('first-token');
    widgets[0]['expired-callback']();
    widgets[0].callback('late-token');
    assert.deepEqual(first.tokens, ['first-token']);
    assert.equal(first.expirations, 1);
    assert.equal(first.failures, 0);
    first.cleanup();

    const second = setup(harness, { retry: true });
    widgets[0].callback('removed-widget-token');
    widgets[1].callback('fresh-token');
    assert.deepEqual(first.tokens, ['first-token']);
    assert.deepEqual(second.tokens, ['fresh-token']);
    second.cleanup();
  } finally { harness.restore(); }
});

test('QR security and queue gates still prevent form submission while blocked', () => {
  const join = fs.readFileSync(path.join(__dirname, '../src/pages/JoinQueuePage.tsx'), 'utf8');
  const drawer = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerQueueJoinPage.tsx'), 'utf8');
  assert.match(join, /!authLoading && \(joinSource === "qr" \|\| !user\)/);
  assert.match(join, /if \(authLoading \|\| submitting \|\| joinRequestPending\.current \|\| otp \|\| csrfRecovery \|\| alternateEntry \|\| guestSessionBlocked\) return/);
  assert.match(join, /if \(shouldUseTurnstile && !turnstileToken\)/);
  assert.match(drawer, /m\.queueJoinUnavailable \|\| \(m\.shouldUseTurnstile && !m\.turnstileReady\)/);
  assert.match(drawer, /securityError && m\.turnstileConfigured[\s\S]*?onClick=\{m\.retryTurnstile\}>Retry security check/);
  assert.match(drawer, /<form id="customer-join-details"[\s\S]*Email me when I’m almost next[\s\S]*ref=\{m\.turnstileContainerRef\}[\s\S]*<\/form>/);
});

test('Customer join errors use the shared toast and keep retry actions in the drawer', () => {
  const drawer = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerQueueJoinPage.tsx'), 'utf8');
  assert.match(drawer, /if \(actionableLoadError\) showCustomerError\(actionableLoadError\)/);
  assert.match(drawer, /if \(securityError\) showCustomerError\(securityError,/);
  assert.match(drawer, /if \(submissionError\) showCustomerError\(submissionError\)/);
  assert.match(drawer, /m\.error === "Live queue updates interrupted\. Reconnecting…" \? "" : m\.error/);
  assert.match(drawer, /!m\.tenantInfo \|\| !snapshot \? \(m\.error \? <Button[^>]*onClick=\{reloadPage\}>Retry loading queue/);
  assert.match(drawer, /<Button[^>]*onClick=\{reloadPage\}>Refresh page/);
  assert.match(drawer, /onClick=\{\(\) => void m\.restoreSecuritySession\(\)\}/);
});

test('queue stream reconnects preserve an existing load error until a snapshot succeeds', () => {
  const join = fs.readFileSync(path.join(__dirname, '../src/pages/JoinQueuePage.tsx'), 'utf8');
  assert.match(join, /eventSource\.onerror = \(\) => \{\s*setError\(\(current\) => current \|\| "Live queue updates interrupted\. Reconnecting…"/);
  assert.match(join, /eventSource\.onmessage = .*?=> \{[\s\S]*?setQueueContext\(\{ apiBase: publicApiBase, snapshot: data \}\);[\s\S]*?setError\(""\)/);
});

test('only exact guest OTP CSRF rejection pauses submission for an explicit session refresh', () => {
  const join = fs.readFileSync(path.join(__dirname, '../src/pages/JoinQueuePage.tsx'), 'utf8');
  assert.match(join, /enableGuestCsrfRecovery && !user && !canSkipOtp[\s\S]*?submitError\.status === 403 && submitError\.code === "CSRF_VALIDATION_FAILED"/);
  assert.match(join, /if \(csrfRecovery \|\| guestSessionBlocked \|\| !shouldUseTurnstile/);
  const recovery = join.slice(join.indexOf('async function restoreSecuritySession'), join.indexOf('async function requestOtp'));
  assert.match(recovery, /csrfRecovery !== "required"/);
  assert.match(recovery, /await readJoinCsrfToken\(controller\.signal\)/);
  assert.match(recovery, /retryTurnstile\(\);\s*setCsrfRecoveryState\(null\)/);
  assert.match(recovery, /status: "refresh-required"/);
  assert.doesNotMatch(recovery, /requestOtp|handleSubmit|credentials:|method:/);
});

test('typed queue admission is guarded in both presentations and after a conflict', () => {
  const join = fs.readFileSync(path.join(__dirname, '../src/pages/JoinQueuePage.tsx'), 'utf8');
  const drawer = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerQueueJoinPage.tsx'), 'utf8');
  assert.match(join, /queueSnapshot\?\.location\?\.queueType \|\| "simple"/u);
  assert.match(join, /submitError\.code === "QUEUE_TYPE_ADMISSION_REQUIRED"\) \{\s*setRejectedAdmissionApiBase\(publicApiBase\)/u);
  assert.match(join, /if \(alternateEntry \|\| !queueSnapshot\) \{/u);
  assert.match(drawer, /alternateEntry\s*\? <Alert[^>]*><Info \/><span>\{alternateQueueEntryMessage\}/u);
  assert.match(join, /vendorProfile\.vendor\.locations\?\.some\(\(location\) => location\.slug === resolvedLocationSlug\)/u);
});

test('Confirm and Details use distinct controls so continuing cannot send a prefilled form', () => {
  const drawer = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerQueueJoinPage.tsx'), 'utf8');
  const confirm = drawer.match(/<Button key="([^"]+)" type="button"[^\n]*>Continue<\/Button>/u);
  const submit = drawer.match(/<Button key="([^"]+)" form="customer-join-details" type="submit"/u);
  assert.ok(confirm && submit);
  assert.notEqual(confirm[1], submit[1]);
});


test('eligible guest QR joins check the session before rendering a challenge or sending OTP', () => {
  const join = fs.readFileSync(path.join(__dirname, '../src/pages/JoinQueuePage.tsx'), 'utf8');
  const drawer = fs.readFileSync(path.join(__dirname, '../src/customer/pages/CustomerQueueJoinPage.tsx'), 'utf8');
  const effect = join.slice(join.indexOf('if (guestSessionCheck !=='), join.indexOf('const invalidateTurnstile'));
  assert.match(join, /guestQrSession = enableGuestCsrfRecovery && joinSource === "qr" && !user/);
  assert.match(join, /checkGuestSession = guestQrSession && !queueJoinUnavailable && !queueIntakePaused/);
  assert.match(join, /apiRequest<\{ csrfToken\?: string \}>\("\/auth\/csrf", \{ signal \}\)/);
  assert.match(effect, /error instanceof ApiError && error.status === 401 \? "ready" : "failed"/);
  assert.match(effect, /if \(!controller.signal.aborted\)/);
  assert.match(effect, /controller.abort\(\)/);
  assert.doesNotMatch(effect, /requestOtp|handleSubmit|retryTurnstile/);
  assert.match(drawer, /onClick=\{m.retryGuestSessionCheck\}>Retry session check/);
});

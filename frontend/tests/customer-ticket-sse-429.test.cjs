require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  isOwnTicketSnapshot,
  parseTicketStreamSnapshot,
  ticketRetryDelay,
} = require("../src/pages/JoinedQueuePage.tsx");

const source = fs.readFileSync(path.resolve(__dirname, "../src/pages/JoinedQueuePage.tsx"), "utf8");
const snapshot = {
  tenant: { slug: "first-vendor" },
  location: { slug: "main" },
  focusTicket: { lookupCode: "ABC123", status: "waiting" },
  stats: { waitingCount: 1 },
  queueDay: { state: "open" },
  queueIntake: { state: "open" },
};

test("ticket stream accepts only this vendor, location, and ticket", () => {
  assert.equal(isOwnTicketSnapshot(snapshot, "first-vendor", "main", "abc123"), true);
  assert.equal(isOwnTicketSnapshot(snapshot, "FIRST-VENDOR", "main", "ABC123"), true);
  assert.equal(isOwnTicketSnapshot(snapshot, "FIRST-VENDOR", "MAIN", "ABC123"), true);
  assert.equal(isOwnTicketSnapshot(snapshot, "first-vendor", " Main ", "ABC123"), true);
  assert.equal(isOwnTicketSnapshot(snapshot, "second-vendor", "main", "ABC123"), false);
  assert.equal(isOwnTicketSnapshot(snapshot, "first-vendor", "other", "ABC123"), false);
  assert.equal(isOwnTicketSnapshot(snapshot, "first-vendor", "OTHER", "ABC123"), false);
  assert.equal(isOwnTicketSnapshot(snapshot, "first-vendor", "main", "OTHER"), false);
  assert.equal(isOwnTicketSnapshot({ ...snapshot, focusTicket: null }, "first-vendor", "main", "ABC123"), false);
  assert.equal(isOwnTicketSnapshot({ ...snapshot, stats: null }, "first-vendor", "main", "ABC123"), false);
});

test("malformed or cross-ticket events cannot replace the current ticket", () => {
  assert.deepEqual(parseTicketStreamSnapshot(JSON.stringify(snapshot), "first-vendor", "main", "ABC123"), snapshot);
  assert.deepEqual(parseTicketStreamSnapshot(JSON.stringify(snapshot), "FIRST-VENDOR", "main", "ABC123"), snapshot);
  assert.deepEqual(parseTicketStreamSnapshot(JSON.stringify(snapshot), "FIRST-VENDOR", "MAIN", "ABC123"), snapshot);
  assert.equal(parseTicketStreamSnapshot("{broken", "first-vendor", "main", "ABC123"), null);
  assert.equal(parseTicketStreamSnapshot(JSON.stringify({ ...snapshot, tenant: { slug: "other" } }), "first-vendor", "main", "ABC123"), null);
  assert.equal(parseTicketStreamSnapshot(JSON.stringify({ ...snapshot, focusTicket: { lookupCode: "OTHER" } }), "first-vendor", "main", "ABC123"), null);
});

test("recovery uses bounded exponential delay and honors the full Retry-After deadline", () => {
  assert.equal(ticketRetryDelay(0, 0, 1000), 2000);
  assert.equal(ticketRetryDelay(1, 0, 1000), 4000);
  assert.equal(ticketRetryDelay(2, 0, 1000), 8000);
  assert.equal(ticketRetryDelay(3, 0, 1000), 16000);
  assert.equal(ticketRetryDelay(10, 0, 1000), 60000);
  assert.equal(ticketRetryDelay(0, 121000, 1000), 120000);
  assert.equal(ticketRetryDelay(3, 1500, 1000), 16000);
});

test("successful recovery reads retain the outage backoff until a valid stream snapshot", () => {
  const readSuccess = source.match(/const loadSnapshot = async \(\) => \{([\s\S]*?)\} catch \(loadError\) \{/);
  assert.ok(readSuccess);
  assert.doesNotMatch(readSuccess[1], /retryCount = 0|retryAfterAt = 0/);
  const streamMessage = source.match(/stream\.onmessage = \(event\) => \{([\s\S]*?)\n      \};/);
  assert.ok(streamMessage);
  assert.match(streamMessage[1], /parseTicketStreamSnapshot\(event\.data,[\s\S]*?retryCount = 0;[\s\S]*?retryAfterAt = 0;/);
  assert.match(source, /const recoverStream = \(\) => \{[\s\S]*?scheduleRead\(ticketRetryDelay\(retryCount, retryAfterAt\)\);\s*retryCount \+= 1;/);
});

test("ticket controller consumes credentialed scoped SSE without a parallel poll", () => {
  assert.match(source, /new EventSource\(`\$\{runtimeApiBaseUrl\(\)\}\$\{basePath\}\/stream\$\{query\}`,[\s\S]*?withCredentials: true/);
  assert.match(source, /stream\.onmessage = \(event\) => \{[\s\S]*?parseTicketStreamSnapshot\(event\.data,[\s\S]*?setSnapshot\(data\)/);
  assert.doesNotMatch(source, /window\.setInterval\([\s\S]*?loadSnapshot/);
  assert.doesNotMatch(source, /stream\.onopen = \(\) => \{\s*void loadSnapshot/);
  assert.match(source, /eventSource\?\.close\(\)/);
  assert.match(source, /readController\?\.abort\(\)/);
});

test("transient failures preserve the last ticket while ownership denial clears it", () => {
  assert.match(source, /status === 401 \|\| status === 403 \|\| status === 404\) \{[\s\S]*?setSnapshot\(null\)/);
  assert.match(source, /status === 429 && loadError instanceof ApiError[\s\S]*?loadError\.retryAt/);
  assert.match(source, /scheduleRead\(ticketRetryDelay\(retryCount, retryAfterAt\)\)/);
  assert.match(source, /stream\.onerror = recoverStream/);
});

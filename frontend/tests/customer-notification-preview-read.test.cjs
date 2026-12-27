require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { hidePendingNotifications, removeReadNotification, readPreviewNotification } = require('../src/customer/components/account/notificationPreviewState.ts');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

test('pending and committed reads hide only their own rows and count', () => {
  const data = { unreadCount: 8, notifications: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
  assert.deepEqual(hidePendingNotifications(data, new Set(['a', 'b'])), { unreadCount: 6, notifications: [{ id: 'c' }] });
  const committed = removeReadNotification(data, 'a');
  assert.deepEqual(hidePendingNotifications(committed, new Set(['a', 'b'])), { unreadCount: 6, notifications: [{ id: 'c' }] });
  assert.equal(data.notifications.length, 3);
});

test('duplicate clicks are suppressed and failure restores only the failed read', async () => {
  const pending = new Set(), a = deferred(), b = deferred();
  const committed = [], failures = [], posts = [];
  const run = (id, request) => readPreviewNotification(id, pending, {
    changed() {}, post() { posts.push(id); return request.promise; },
    commit() { committed.push(id); }, async refresh() {}, failed() { failures.push(id); }
  });
  const first = run('a', a), second = run('b', b);
  await run('a', a);
  assert.deepEqual(posts, ['a', 'b']);
  assert.deepEqual([...pending], ['a', 'b']);
  a.reject(new Error('failed'));
  await first;
  assert.deepEqual([...pending], ['b']);
  b.resolve();
  await second;
  assert.deepEqual(committed, ['b']);
  assert.deepEqual(failures, ['a']);
  assert.equal(pending.size, 0);
});

test('refresh failure does not undo a successful read', async () => {
  const pending = new Set();
  let committed = false, failed = false;
  await readPreviewNotification('a', pending, {
    changed() {}, async post() {}, commit() { committed = true; },
    async refresh() { throw new Error('offline'); }, failed() { failed = true; }
  });
  assert.equal(committed, true);
  assert.equal(failed, false);
  assert.equal(pending.size, 0);
});

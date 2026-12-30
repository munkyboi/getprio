require('tsx/cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { selectedNamedMembers, hasParallelNamedConflict, isParallelNamedUnavailable } = require('../src/vendor/requestNamedConflict');

const resource = (id, extras = []) => ({ resourceMemberId: id, extras });
const rows = [
  { courts: [resource('remy')] },
  { courts: [resource('other', [{ resourceMemberIds: ['remy'] }])] },
];

test('parallel detects duplicate named resources including extras and preserves sequential selections', () => {
  assert.deepEqual(selectedNamedMembers(rows), ['remy', 'other', 'remy']);
  assert.equal(hasParallelNamedConflict(rows, 'parallel'), true);
  assert.equal(hasParallelNamedConflict(rows, 'sequential'), false);
  assert.equal(hasParallelNamedConflict([{ courts: [resource('remy'), resource(null)] }], 'parallel'), false);
});

test('a simultaneous member is unavailable on another card while selected cards remain removable', () => {
  assert.equal(isParallelNamedUnavailable(rows, 'parallel', 'remy', false), true);
  assert.equal(isParallelNamedUnavailable(rows, 'parallel', 'remy', true), false);
  assert.equal(isParallelNamedUnavailable(rows, 'parallel', 'new-member', false), false);
  assert.equal(isParallelNamedUnavailable(rows, 'sequential', 'remy', false), false);
});

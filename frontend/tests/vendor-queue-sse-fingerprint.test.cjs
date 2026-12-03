require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { publicQueueSnapshotFingerprint } = require('../src/vendor/queueCounterLiveUpdates.ts');

test('public queue recovery snapshots ignore clock-only changes but keep operational changes', () => {
  const base = {queueDay:{state:'open',serverNow:'2026-12-03T00:00:00Z'},nextUp:[{id:'ticket-1',status:'waiting'}],stats:{waiting:1}};
  const fingerprint = publicQueueSnapshotFingerprint(base);
  assert.equal(publicQueueSnapshotFingerprint({...base,queueDay:{...base.queueDay,serverNow:'2026-12-03T00:00:15Z'}}),fingerprint);
  assert.notEqual(publicQueueSnapshotFingerprint({...base,nextUp:[{id:'ticket-1',status:'called'}]}),fingerprint);
  assert.notEqual(publicQueueSnapshotFingerprint({...base,queueDay:{...base.queueDay,state:'closed'}}),fingerprint);
});

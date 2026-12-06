require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { coordinateMaintenanceStream } = require('../src/components/maintenanceStreamCoordinator.ts');

test('visible tabs share leadership, exchange public messages and transfer on close', async () => {
  const originalNavigator = global.navigator, OriginalChannel = global.BroadcastChannel;
  const channels = new Set(), waiting = [];
  let held = false;
  class Channel {
    constructor() { channels.add(this); }
    postMessage(data) { for (const other of channels) if (other !== this) other.onmessage?.({ data }); }
    close() { channels.delete(this); }
  }
  const acquire = () => {
    if (held) return;
    const entry = waiting.shift();
    if (!entry) return;
    if (entry.signal.aborted) { entry.reject(new Error('aborted')); return acquire(); }
    held = true;
    Promise.resolve().then(entry.callback).then(() => { held = false; entry.resolve(); acquire(); }, entry.reject);
  };
  Object.defineProperty(global, 'navigator', { configurable: true, value: { locks: { request(_name, { signal }, callback) {
    return new Promise((resolve, reject) => { waiting.push({ signal, callback, resolve, reject }); acquire(); });
  } } } });
  global.BroadcastChannel = Channel;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const states = [[], []], messages = [[], []];
  let a, b;
  try {
    a = coordinateMaintenanceStream({ onLeadership: value => states[0].push(value), onMessage: value => messages[0].push(value) });
    b = coordinateMaintenanceStream({ onLeadership: value => states[1].push(value), onMessage: value => messages[1].push(value) });
    await flush();
    assert.deepEqual(states, [[true], []]);
    a.publish({ revision: '2', enabled: true });
    assert.deepEqual(messages[1], [{ revision: '2', enabled: true }]);
    b.publish({ revision: '3' });
    assert.deepEqual(messages[0], []);
    a.stop(); await flush();
    assert.deepEqual(states, [[true, false], [true]]);
    b.stop(); await flush();
    assert.equal(channels.size, 0);
    assert.equal(held, false);
  } finally {
    a?.stop(); b?.stop();
    Object.defineProperty(global, 'navigator', { configurable: true, value: originalNavigator });
    global.BroadcastChannel = OriginalChannel;
  }
});

test('unsupported browsers use one independent connection and dispose cleanly', () => {
  const originalNavigator = global.navigator, OriginalChannel = global.BroadcastChannel;
  Object.defineProperty(global, 'navigator', { configurable: true, value: {} });
  global.BroadcastChannel = undefined;
  try {
    const states = [];
    const coordinator = coordinateMaintenanceStream({ onLeadership: value => states.push(value), onMessage: () => {} });
    coordinator.stop(); coordinator.stop();
    assert.deepEqual(states, [true, false]);
  } finally {
    Object.defineProperty(global, 'navigator', { configurable: true, value: originalNavigator });
    global.BroadcastChannel = OriginalChannel;
  }
});

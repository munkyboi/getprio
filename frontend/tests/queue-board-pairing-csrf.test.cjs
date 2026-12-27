require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { requestBoardPairing } = require('../src/pages/requestBoardPairing.ts');
async function scenario(responses, active = () => true) {
  const saved = { window: global.window, document: global.document, fetch: global.fetch };
  const storage = new Map(), calls = [];
  global.window = { sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } };
  global.document = { cookie: '' };
  global.fetch = async (url, options) => { calls.push({ url, options }); const response = responses.shift(); if (!response) throw new Error('Unexpected request'); return new Response(JSON.stringify(response.body), { status: response.status }); };
  try { return { value: await requestBoardPairing('/queue-board/test', active), calls }; }
  finally { Object.assign(global, saved); }
}
const csrf = { status: 403, body: { code: 'CSRF_VALIDATION_FAILED' } };
test('pairing restores session CSRF and retries once', async () => {
  const { value, calls } = await scenario([csrf, { status: 200, body: { csrfToken: 'fixture-token' } }, { status: 200, body: { code: 'pending' } }]);
  assert.equal(value.code, 'pending');
  assert.deepEqual(calls.map(call => [new URL(call.url).pathname, call.options.method]), [['/api/queue-board/test/pairing', 'POST'], ['/api/auth/csrf', 'GET'], ['/api/queue-board/test/pairing', 'POST']]);
  assert.equal(calls[2].options.headers['X-CSRF-Token'], 'fixture-token');
});
test('pairing does not retry a different denial', async () => { await assert.rejects(scenario([{ status: 403, body: { code: 'FORBIDDEN' } }]), error => error.code === 'FORBIDDEN'); });
test('pairing stops before bootstrap when inactive', async () => { const { value, calls } = await scenario([csrf], () => false); assert.equal(value, undefined); assert.equal(calls.length, 1); });
test('pairing stops before retry when inactive', async () => { let count = 0; const { value, calls } = await scenario([csrf, { status: 200, body: { csrfToken: 'fixture-token' } }], () => ++count === 1); assert.equal(value, undefined); assert.equal(calls.length, 2); });
test('pairing does not retry a second CSRF rejection', async () => { await assert.rejects(scenario([csrf, { status: 200, body: { csrfToken: 'fixture-token' } }, csrf]), error => error.code === 'CSRF_VALIDATION_FAILED'); });

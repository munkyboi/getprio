'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const backend = path.resolve(__dirname, '..');
const script = String.raw`
require('tsx/cjs');
const Module = require('node:module');
const original = Module._load;
Module._load = function(name, ...args) {
  if (name === 'pg') return { Pool: class { async query() { return { rows: [] }; } async end() {} } };
  if (name === './services/releaseSourceTreeMeasurement' && process.env.TEST_OBSERVATION_FAILURE === '1') return { measureSourceTree() { throw new Error('private/path'); } };
  return original.call(this, name, ...args);
};
const application = require('./src/app.ts');
const app = application.default || application;
const http = require('node:http');
const server = app.listen(0, '127.0.0.1', () => {
  const request = http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/health', headers: { host: '127.0.0.1:5091' } }, response => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { body += chunk; });
    response.on('end', () => { console.log('RESULT=' + body); server.close(); });
  });
  request.on('error', error => { console.error(error); server.close(); process.exitCode = 1; });
});
`;

function observe(flag) {
  const env = { ...process.env, NODE_ENV: 'test', LOCAL_API_PROFILE: 'core', LOCAL_API_ORIGIN: 'http://127.0.0.1:5091', RELEASE_SOURCE_OBSERVATION: flag };
  const child = spawnSync(process.execPath, ['-e', script], { cwd: backend, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
  const line = child.stdout.split('\n').find(value => value.startsWith('RESULT='));
  assert.ok(line, 'actual health response missing');
  return JSON.parse(line.slice('RESULT='.length));
}

test('source observation is absent by default and opt-in reports the actual source tree', () => {
  assert.equal(observe('').sourceTreeObservation, undefined);
  const observed = observe('1').sourceTreeObservation;
  const { measureSourceTree } = require('../src/services/releaseSourceTreeMeasurement');
  const expected = measureSourceTree(path.join(backend, 'src'));
  assert.deepEqual(observed, expected);
  assert.match(observed.digest, /^[a-f0-9]{64}$/);
});

test('enabled source observation fails initialization without exposing the underlying path', () => {
  const env = { ...process.env, NODE_ENV: 'test', LOCAL_API_PROFILE: 'core', RELEASE_SOURCE_OBSERVATION: '1', TEST_OBSERVATION_FAILURE: '1' };
  const child = spawnSync(process.execPath, ['-e', script], { cwd: backend, env, encoding: 'utf8', timeout: 30000 });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /Release source observation failed/);
  assert.doesNotMatch(child.stderr, /private\/path/);
});

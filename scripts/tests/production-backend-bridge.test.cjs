'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { invoke, backendAdapter } = require('../production-backend-bridge.cjs');
const id = 'a'.repeat(24), anchor = 'b'.repeat(64);
test('uses fixed command and passes only the inherited lock descriptor', () => {
  let observed;
  const result = invoke('apply', { id, anchor, lockFd: 5 }, (...args) => {
    observed = args; return { status: 0, signal: null, stdout: 'released\n' };
  });
  assert.equal(result, 'released');
  assert.deepEqual(observed.slice(0, 2), ['/usr/bin/python3', ['-I', '/root/getprio-runtime-lock/production-backend-adapter.py']]);
  assert.deepEqual(observed[2].stdio, ['pipe', 'pipe', 'ignore', 'ignore', 'ignore', 5]);
  assert.equal(JSON.parse(observed[2].input).state, '/var/www/getprio/backend/.release-state.' + id);
});
test('maps backend outcomes and verification to coordinator contract', () => {
  let response = 'released\n';
  const backend = backendAdapter({ id, anchor, lockFd: 5 }, () => ({ status: 0, stdout: response }));
  assert.equal(backend.apply(), 'ready');
  response = 'recovered\n';
  assert.equal(backend.apply(), 'recovered');
  response = 'verified\n';
  assert.equal(backend.verifyRecovered(), true);
  assert.throws(() => backend.recoverStopped(), /requires an operator/);
});
test('invalid input, timeout and unrecognized response fail closed', () => {
  assert.throws(() => invoke('apply', { id: '../x', anchor, lockFd: 5 }), /Invalid backend request/);
  assert.throws(() => invoke('apply', { id, anchor, lockFd: 5 }, () => ({ error: new Error('timeout') })), /outcome uncertain/);
  assert.throws(() => invoke('apply', { id, anchor, lockFd: 5 }, () => ({ status: 0, stdout: 'unexpected\n' })), /Invalid backend response/);
});
test('prepare binds the validated target revision', () => {
  const target = 'c'.repeat(40);
  let request;
  assert.equal(invoke('prepare', { id, lockFd: 5, target }, (_bin, _args, options) => {
    request = JSON.parse(options.input);
    return { status: 0, stdout: anchor + '\n' };
  }), anchor);
  assert.equal(request.target, target);
  assert.throws(() => invoke('prepare', { id, lockFd: 5 }), /Invalid backend request/);
  assert.throws(() => invoke('apply', { id, lockFd: 5, anchor, target }), /Invalid backend request/);
});

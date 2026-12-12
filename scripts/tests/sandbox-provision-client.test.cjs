'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createSandboxProvisionClient } = require('../sandbox-provision-client.cjs');
class Client { constructor(config) { this.config = config; } }
const input = { Client, connectionString: 'postgres://fixture:synthetic%40pass@127.0.0.1:55432/postgres' };
test('uses only the fixed private Unix bridge for sandbox admin and target', (t) => {
  t.mock.method(fs, 'lstatSync', name => ({ uid: 0, mode: name === '/run' ? 0o755 : 0o700,
    isDirectory: () => !name.endsWith('.55432'), isSocket: () => name.endsWith('.55432'), isSymbolicLink: () => false }));
  const client = createSandboxProvisionClient(input);
  assert.equal(client.config.host, '/run/getprio-sandbox-provision');
  assert.equal(client.config.port, 55432);
  assert.equal(client.config.database, 'postgres');
  assert.equal(client.config.password, 'synthetic@pass');
  assert.equal(createSandboxProvisionClient({ ...input, connectionString: input.connectionString.replace('/postgres', '/getprio_sandbox') }).config.database, 'getprio_sandbox');
});
test('refuses a bridge socket not owned by root', (t) => {
  t.mock.method(fs, 'lstatSync', name => ({ uid: name.endsWith('.55432') ? 1000 : 0, mode: 0o700,
    isDirectory: () => !name.endsWith('.55432'), isSocket: () => name.endsWith('.55432'), isSymbolicLink: () => false }));
  assert.throws(() => createSandboxProvisionClient(input));
});
test('rejects alternate network targets, ports, databases and options', () => {
  for (const value of [input.connectionString.replace('127.0.0.1', 'example.com'), input.connectionString.replace('55432', '5432'),
    input.connectionString.replace('/postgres', '/production'), `${input.connectionString}?sslmode=disable`, input.connectionString.replace(':synthetic%40pass', '')]) {
    assert.throws(() => createSandboxProvisionClient({ ...input, connectionString: value }));
  }
});

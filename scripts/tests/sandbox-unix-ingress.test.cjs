'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createIngress, verifySocketDirectory } = require('../sandbox-unix-ingress.cjs');

test('proxies a Unix socket to the private TCP listener and closes cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-ingress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = net.createServer((socket) => socket.pipe(socket));
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));
  const socketPath = path.join(dir, 'ingress.sock');
  const ingress = createIngress({ socketPath, connect: () => net.connect(target.address().port, '127.0.0.1') });
  await ingress.listen();
  const client = net.connect(socketPath);
  const result = new Promise((resolve, reject) => { client.once('data', resolve); client.once('error', reject); });
  client.write('hello');
  assert.equal((await result).toString(), 'hello');
  await ingress.close();
});

test('rejects an existing socket and invalid path', async (t) => {
  assert.throws(() => createIngress({ socketPath: 'relative' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-ingress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'existing');
  fs.writeFileSync(socketPath, 'preserve');
  await assert.rejects(createIngress({ socketPath }).listen());
  assert.equal(fs.readFileSync(socketPath, 'utf8'), 'preserve');
});

test('requires the runtime-owned socket directory without group or world writes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-ingress-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uid = process.getuid();
  verifySocketDirectory(dir, uid);
  assert.throws(() => verifySocketDirectory(dir, 0));
  fs.chmodSync(dir, 0o770);
  assert.throws(() => verifySocketDirectory(dir, uid));
  fs.chmodSync(dir, 0o700);
  const link = `${dir}-link`;
  fs.symlinkSync(dir, link);
  t.after(() => fs.unlinkSync(link));
  assert.throws(() => verifySocketDirectory(link, uid));
});

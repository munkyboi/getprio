require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveLegacyEmailRedirect: resolve } = require('../src/surfaces/legacyEmailRedirect.ts');
const origins = ['https://getprio.online','https://app.getprio.online','https://vendor.getprio.online'];

test('historical email actions go to the right app with only required ticket data', () => {
  assert.equal(resolve('https://getprio.online/vendors?next=https://evil.invalid',...origins),'https://app.getprio.online/vendors');
  assert.equal(resolve('https://getprio.online/dashboard',...origins),'https://vendor.getprio.online/dashboard');
  assert.equal(resolve('https://getprio.online/account/bookings/abc-123',...origins),'https://app.getprio.online/account/bookings/abc-123');
  assert.equal(resolve('https://getprio.online/ticket/shop?ticket=AB%20123&next=https://evil.invalid#token',...origins),'https://app.getprio.online/ticket/shop?ticket=AB+123');
  assert.equal(resolve('https://getprio.online/ticket/salon--east/branch--one?ticket=ABC',...origins),'https://app.getprio.online/ticket/salon--east/branch--one?ticket=ABC');
});

test('unknown, malformed and ambiguous paths cannot redirect or disclose ticket data', () => {
  for (const value of ['https://evil.invalid/vendors','https://getprio.online/dashboard/queue','https://getprio.online/login?resetToken=private','https://getprio.online/ticket/shop?ticket=a&ticket=b','https://getprio.online/ticket/shop','https://getprio.online/%2e%2e/vendors','https://getprio.online/ticket/%2f%2fevil?ticket=ABC','https://getprio.online/ticket/-bad?ticket=ABC','https://getprio.online/ticket/bad-/x?ticket=ABC','https://getprio.online/ticket/shop/..%2fadmin?ticket=ABC']) assert.equal(resolve(value,...origins),null,value);
  assert.equal(resolve('http://localhost:5190/vendors','http://localhost:5190','http://localhost:5191','http://localhost:5192'),'http://localhost:5191/vendors');
  assert.equal(resolve('https://getprio.online/ticket/shop?ticket=ABC',origins[0],'https://user:secret@evil.invalid',origins[2]),null);
  assert.equal(resolve('https://getprio.online/ticket/shop?ticket=ABC',origins[0],'http://evil.invalid',origins[2]),null);
});

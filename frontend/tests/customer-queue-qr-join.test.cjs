require('tsx/cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveCustomerJoin } = require('../src/customer/components/account/resolveCustomerJoin.ts');

const localOrigin = 'http://localhost:5191';
const customerOrigin = 'https://app.getprio.online';
const id = 'c3d635a0-7dd4-4b75-bd69-bd34c4a283f8';
const route = '/join/example-shop/main';

test('resolves a Vendor queue QR to the Customer join route', () => {
  assert.equal(
    resolveCustomerJoin(`${customerOrigin}${route}?source=qr&id=${id}`, localOrigin, customerOrigin),
    `${route}?source=qr&id=${id}`,
  );
  assert.equal(
    resolveCustomerJoin(`${route}?id=${id.toUpperCase()}&source=qr`, localOrigin, customerOrigin),
    `${route}?source=qr&id=${id}`,
  );
});

test('preserves plain Customer join links', () => {
  for (const link of [route, `${route}/`, `${customerOrigin}${route}`, `${localOrigin}${route}`]) {
    assert.equal(resolveCustomerJoin(link, localOrigin, customerOrigin), route);
  }
  assert.equal(resolveCustomerJoin(`${route}?source=qr`, localOrigin, customerOrigin), `${route}?source=qr`);
  assert.equal(resolveCustomerJoin('/join/example-shop', localOrigin, customerOrigin), '/join/example-shop');
});

test('rejects malformed or unrelated queue QR parameters', () => {
  const invalid = [
    `${route}?id=${id}`,
    `${route}?source=manual&id=${id}`,
    `${route}?source=qr&id=12345678`,
    `${route}?source=qr&id=${id}&next=https://evil.example`,
    `${route}?source=qr&source=qr`,
    `${route}?source=qr&id=${id}&id=${id}`,
    `${route}?source=qr&`,
    `${route}?source=qr?id=${id}`,
    `${route}#fragment`,
  ];
  for (const link of invalid) assert.equal(resolveCustomerJoin(link, localOrigin, customerOrigin), null, link);
});

test('rejects non-Customer origins and paths', () => {
  const invalid = [
    `https://getprio.online${route}?source=qr&id=${id}`,
    `https://www.getprio.online${route}?source=qr&id=${id}`,
    `https://vendor.getprio.online${route}?source=qr&id=${id}`,
    `http://app.getprio.online${route}?source=qr&id=${id}`,
    `https://app.getprio.online.evil.example${route}?source=qr&id=${id}`,
    `https://user@app.getprio.online${route}?source=qr&id=${id}`,
    `//app.getprio.online${route}?source=qr&id=${id}`,
    '/join/example-shop/../main',
    '/join/example-shop/%6dain',
    '/join/example-shop\\main',
    '/vendors/example-shop',
  ];
  for (const link of invalid) assert.equal(resolveCustomerJoin(link, localOrigin, customerOrigin), null, link);
  assert.equal(resolveCustomerJoin(route, 'https://evil.example', customerOrigin), null);
});

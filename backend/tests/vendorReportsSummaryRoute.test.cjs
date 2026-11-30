const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('mounted report route enforces authentication, tenant and location scope', () => {
  const script = String.raw`
const assert = require('node:assert/strict');
const Module = require('node:module');
const jwt = require('jsonwebtoken');
const original = Module._load;
let calls = 0;
let role = 'owner';
let assigned = false;
Module._load = function(name, ...args) {
  if (name === 'dotenv') return { config() { return { parsed: {} }; } };
  if (name === 'pg') return { Pool: class { async query() { throw new Error('Report route must not use DB in this test'); } async end() {} } };
  if (name === '../repositories/users') return { findUserById: async () => ({ _id: '1', roles: ['vendor'], mfaEnabled: true,
    tenantMemberships: [{ tenantId: '1', role, isActive: true }] }) };
  if (name === '../repositories/authSessions') return { findSessionById: async () => ({ _id: '1', surface: 'app',
    status: 'active', expiresAt: '2099-01-01', mfaVerifiedAt: '2026-11-30' }), touchSession: async () => {} };
  if (name === '../repositories/tenants') return { findTenantBySlug: async (slug) => ({ _id: slug === 'own' ? '1' : '2', slug }) };
  if (name === '../repositories/storeLocations') return { findLocationByTenantAndSlug: async (tenantId, slug) =>
    tenantId === '1' && slug === 'ayala' ? { _id: '10', slug, timezone: 'Asia/Manila', tenantId: '1' } : null };
  if (name === '../repositories/tenantMembershipLocations') return { userHasLocationAssignment: async () => assigned };
  if (name === '../services/vendorReportsSummaryService') return { getVendorReportsSummary: async ({ tenant, location, from, to }) => {
    calls++;
    assert.equal(tenant._id, '1'); assert.equal(location._id, '10');
    assert.equal(from, '2026-11-29'); assert.equal(to, '2026-12-01');
    return { scope: { tenantSlug: tenant.slug, locationSlug: location.slug, timezone: location.timezone }, daily: [], totals: {} };
  } };
  return original.call(this, name, ...args);
};
(async () => {
  const imported = await import('./src/app.ts');
  const app = imported.default.default || imported.default;
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const token = jwt.sign({ sub: '1', session_id: 1 }, process.env.JWT_SECRET);
  const route = '/api/vendor/tenant/own/reports/summary?location=ayala&from=2026-11-29&to=2026-12-01';
  async function request(url, authenticated = true) {
    const response = await fetch(base + url, { headers: authenticated ? { Authorization: 'Bearer ' + token } : {} });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  try {
    assert.equal((await request(route, false)).status, 401);
    assert.equal((await request(route.replace('/own/', '/foreign/'))).status, 403);
    assert.equal((await request(route.replace('location=ayala', 'location=other'))).status, 404);
    assert.equal((await request(route.replace('location=ayala&', ''))).status, 400);
    assert.equal(calls, 0);
    const result = await request(route);
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(result.body.scope, { tenantSlug: 'own', locationSlug: 'ayala', timezone: 'Asia/Manila' });
    assert.equal(calls, 1);
    role = 'staff';
    assert.equal((await request(route)).status, 403);
    assert.equal(calls, 1);
    assigned = true;
    assert.equal((await request(route)).status, 200);
    assert.equal(calls, 2);
  } finally { await new Promise(resolve => server.close(resolve)); await require('./src/config/db').pool.end(); }
})().catch(error => { console.error(error); process.exitCode = 1; });`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000,
    env: { ...process.env, NODE_ENV: 'test', API_ENVIRONMENT: 'production',
      JWT_SECRET: 'offline-vendor-reports-test-secret', DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/never_connected',
      AUTH_COOKIE_SECURE: 'false' }
  });
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('the actual API limits distinct sanitized client addresses separately and trusts only loopback', () => {
  const script = String.raw`
    const assert = require('node:assert/strict');
    (async () => {
      const imported = await import('./src/app.ts');
      const app = imported.default.default || imported.default;
      const trust = app.get('trust proxy fn');
      assert.equal(trust('127.0.0.1'), true);
      assert.equal(trust('::1'), true);
      assert.equal(trust('203.0.113.9'), false);
      assert.equal(trust('2606:4700::1111'), false);
      const proxyaddr = require('proxy-addr');
      assert.equal(proxyaddr({ socket: { remoteAddress: '203.0.113.9' }, headers: { 'x-forwarded-for': '198.51.100.10', 'cf-connecting-ip': '198.51.100.11' } }, trust), '203.0.113.9');
      assert.equal(proxyaddr({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': '2606:4700::1111' } }, trust), '2606:4700::1111');
      const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      try {
        const url = 'http://127.0.0.1:' + server.address().port + '/api/health';
        const request = async (address, extra = {}) => {
          const response = await fetch(url, { headers: { 'X-Forwarded-For': address, ...extra } });
          assert.equal(response.status, 200);
          return Number(response.headers.get('ratelimit-remaining'));
        };
        const first = await request('198.51.100.10');
        assert.equal(await request('198.51.100.11'), first);
        assert.equal(await request('198.51.100.10'), first - 1);
        assert.equal(await request('2606:4700::1111'), first);
        assert.equal(await request('198.51.100.12', { 'CF-Connecting-IP': '198.51.100.10' }), first);
      } finally {
        await new Promise(resolve => server.close(resolve));
      }

      // The Nginx contract replaces caller X-Forwarded-Host with $host. Express
      // uses that header for req.hostname once loopback proxy trust is enabled.
      const Module = require('node:module');
      const express = require('express');
      const originalLoad = Module._load;
      Module._load = function(request, parent, isMain) {
        if (parent?.filename.endsWith('/routes/accountRoutes.js')) {
          if (request === '../middleware/auth') return {
            authenticate: (req, _res, next) => { req.user = { _id: 'owner-1' }; next(); },
            assertTenantPermission: () => {},
          };
          if (request === '../services/ticketBarcodeService') return {
            issueForOwner: async () => ({ barcode: 'test-only' }),
          };
        }
        return originalLoad.apply(this, arguments);
      };
      delete require.cache[require.resolve('./src/routes/accountRoutes.js')];
      let accountRoutes;
      try { accountRoutes = require('./src/routes/accountRoutes.js'); }
      finally { Module._load = originalLoad; }
      const routed = express();
      routed.set('trust proxy', 'loopback');
      routed.use('/api/account', accountRoutes);
      routed.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ message: error.message }));
      const routeServer = await new Promise(resolve => {
        const listener = routed.listen(0, '127.0.0.1', () => resolve(listener));
      });
      try {
        const barcodeUrl = 'http://127.0.0.1:' + routeServer.address().port + '/api/account/queue/tickets/ticket-1/barcode';
        const call = async forwardedHost => fetch(barcodeUrl, {
          method: 'POST',
          headers: { Host: 'sandbox-api.getprio.online', 'X-Forwarded-Host': forwardedHost },
        });
        assert.equal((await call('sandbox-api.getprio.online')).status, 404);
        assert.equal((await call('api.getprio.online')).status, 200);
      } finally {
        await new Promise(resolve => routeServer.close(resolve));
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000,
    env: {
      ...process.env, NODE_ENV: 'test', API_ENVIRONMENT: 'production', LOCAL_API_PROFILE: '',
      LOCAL_POOL_DEMO_ENABLED: '0', JWT_SECRET: 'offline-proxy-test-secret',
      DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/offline_never_connected',
      AUTH_COOKIE_SECURE: 'false',
    },
  });
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
});

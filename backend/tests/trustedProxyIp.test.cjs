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

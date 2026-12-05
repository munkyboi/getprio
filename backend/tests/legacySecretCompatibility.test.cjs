const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('explicit legacy configuration preserves existing encrypted factors and key hashes', () => {
  const script = `
    const Module = require('node:module');
    const load = Module._load;
    Module._load = function(name, ...args) {
      if (name === 'dotenv') return { config() { return { parsed: {} }; } };
      return load.call(this, name, ...args);
    };
    const crypto = require('node:crypto');
    const mfa = require('./src/services/mfaService');
    const jwt = process.env.JWT_SECRET;
    const oldFactor = mfa.encryptSecret('SYNTHETIC-MFA', jwt);
    const oldRecoveryHash = mfa.hashRecoveryCode('ABCD-EFGH', jwt);
    const oldApiHash = crypto.scryptSync('gpk_live_fake', jwt, 32).toString('hex');
    const env = require('./src/config/env');
    const keys = require('./src/services/developerApiKeyService');
    require('node:assert/strict').equal(mfa.decryptSecret(oldFactor, env.mfaEncryptionSecret), 'SYNTHETIC-MFA');
    require('node:assert/strict').equal(mfa.hashRecoveryCode('ABCD-EFGH', env.mfaRecoveryPepper), oldRecoveryHash);
    require('node:assert/strict').equal(keys.hashApiKey('gpk_live_fake'), oldApiHash);
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000,
    env: { ...process.env, NODE_ENV: 'production', LOCAL_API_PROFILE: 'core',
      JWT_SECRET: 'J'.repeat(40), CSRF_SECRET: '', MFA_ENCRYPTION_SECRET: '',
      MFA_RECOVERY_PEPPER: '', DEVELOPER_API_KEY_PEPPER: '',
      APP_BASE_URL: 'https://app.example.test', MOBILE_QR_BASE_URL: 'https://app.example.test',
      DEVELOPER_WEBHOOK_ENCRYPTION_KEY: 'W'.repeat(64),
      LEGACY_SHARED_SECRET_COMPATIBILITY: 'true' }
  });
  assert.equal(result.status, 0, result.stderr);
});

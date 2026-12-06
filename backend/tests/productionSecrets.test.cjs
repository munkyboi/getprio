const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const backendRoot = path.resolve(__dirname, '..');
const secretNames = [
  'JWT_SECRET',
  'CSRF_SECRET',
  'MFA_ENCRYPTION_SECRET',
  'MFA_RECOVERY_PEPPER',
  'DEVELOPER_API_KEY_PEPPER'
];
const validSecrets = Object.fromEntries(secretNames.map((name, index) => [
  name,
  String.fromCharCode(65 + index).repeat(40)
]));

function loadConfig(modulePath, overrides = {}, nodeEnv = 'production') {
  const script = "const Module=require('node:module');const load=Module._load;Module._load=function(name,...args){if(name==='dotenv')return {config(){return {parsed:{}};}};return load.call(this,name,...args);};require(process.argv[1]);";
  return spawnSync(process.execPath, modulePath.endsWith('.ts')
    ? ['--import', 'tsx', '-e', script, modulePath]
    : ['-e', script, modulePath], {
    cwd: backendRoot,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      NODE_ENV: nodeEnv,
      LOCAL_API_PROFILE: 'core',
      APP_BASE_URL: 'https://app.example.test',
      MOBILE_QR_BASE_URL: 'https://app.example.test',
      DEVELOPER_WEBHOOK_ENCRYPTION_KEY: 'W'.repeat(64),
      LEGACY_SHARED_SECRET_COMPATIBILITY: '',
      ...validSecrets,
      ...overrides
    }
  });
}

for (const modulePath of ['./src/config/env.js', './src/config/env.ts']) {
  test(`${modulePath} accepts distinct configured production secrets`, () => {
    const result = loadConfig(modulePath);
    assert.equal(result.status, 0, result.stderr);
  });

  test(`${modulePath} rejects documented placeholders, missing values, and short secrets`, () => {
    for (const name of secretNames) {
      for (const value of ['CHANGE_THIS_TO_A_LONG_RANDOM_SECRET', '', 'short']) {
        const result = loadConfig(modulePath, { [name]: value });
        assert.notEqual(result.status, 0, `${name} accepted an invalid secret`);
        assert.match(result.stderr, new RegExp(name));
      }
    }
  });

  test(`${modulePath} rejects reused secrets across every production purpose`, () => {
    for (let index = 1; index < secretNames.length; index++) {
      for (let earlier = 0; earlier < index; earlier++) {
        const name = secretNames[index];
        const result = loadConfig(modulePath, { [name]: validSecrets[secretNames[earlier]] });
        assert.notEqual(result.status, 0, `${name} reused ${secretNames[earlier]}`);
        assert.match(result.stderr, new RegExp(name));
      }
    }
  });

  test(`${modulePath} preserves nonproduction local defaults`, () => {
    const result = loadConfig(modulePath, Object.fromEntries(secretNames.map(name => [name, ''])), 'development');
    assert.equal(result.status, 0, result.stderr);
  });

  test(`${modulePath} legacy mode is explicit and rejects mixed or weak configuration`, () => {
    const missing = Object.fromEntries(secretNames.slice(1).map(name => [name, '']));
    const legacy = { ...missing, LEGACY_SHARED_SECRET_COMPATIBILITY: 'true' };
    const allowed = loadConfig(modulePath, legacy);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stderr, /Legacy shared-secret compatibility is enabled/);
    assert.notEqual(loadConfig(modulePath, { ...legacy, JWT_SECRET: 'short' }).status, 0);
    for (const name of secretNames.slice(1)) {
      const partial = loadConfig(modulePath, { ...legacy, [name]: validSecrets[name] });
      assert.notEqual(partial.status, 0, `${name} mixed with legacy mode`);
    }
    assert.notEqual(loadConfig(modulePath, { ...legacy, LEGACY_SHARED_SECRET_COMPATIBILITY: 'TRUE' }).status, 0);
  });
}

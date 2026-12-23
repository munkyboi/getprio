'use strict';

// Held primitive only. The caller must authenticate its own executable and
// dependencies, hold the existing writer lock with no pending operation, bind
// the running API identity and source/runtime baseline, exclude competing
// writers, and contain the captured values. This reconstructs current configuration;
// it does not prove that an older running process loaded the same pepper.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const decimal = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const fingerprint = (cluster, id) => createHash('sha256').update(`${cluster}:${id}`).digest('hex');
const identityKeys = ['clusterId', 'databaseId', 'roleId'];
const hasIdentityShape = value => value && Object.keys(value).length === identityKeys.length && identityKeys.every(key => Object.hasOwn(value, key));
const fields = ['DATABASE_URL', 'DATABASE_SSL', 'DATABASE_SSL_CA', 'DATABASE_SSL_CA_FILE', 'DEVELOPER_API_KEY_PEPPER', 'JWT_SECRET'];

function selectEnvironment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Environment unavailable');
  const result = {};
  for (const key of fields) {
    const item = value[key];
    if (item !== undefined && (typeof item !== 'string' || item.length > 16384 || item.includes('\0'))) throw new Error('Environment unavailable');
    result[key] = item || '';
  }
  if (!result.DATABASE_URL || !(result.DEVELOPER_API_KEY_PEPPER || result.JWT_SECRET)) throw new Error('Environment unavailable');
  return result;
}

// Output is tentative until the final boundary checks succeed. A caller must
// authenticate its execution boundary, enforce a deadline, and never log it.
async function capture({ boundary, snapshot, environment, baseline, measure, output, expectedDatabase, expectedRole }) {
  if (![boundary, snapshot, environment, baseline, measure, output].every(x => typeof x === 'function') ||
      ![expectedDatabase, expectedRole].every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))) throw new Error('Capture unavailable');
  try {
    if (await boundary() !== true) throw new Error();
    const before = await snapshot();
    if (typeof before !== 'string' || !before || before.length > 4096) throw new Error();
    const first = selectEnvironment(await environment());
    const expected = await baseline();
    const actual = await measure(first);
    if (!hasIdentityShape(expected) || !hasIdentityShape(actual) ||
        !identityKeys.every(key => decimal(expected[key]) && actual[key] === expected[key]) ||
        fingerprint(expected.clusterId, expected.databaseId) !== expectedDatabase ||
        fingerprint(expected.clusterId, expected.roleId) !== expectedRole) throw new Error();
    const second = selectEnvironment(await environment());
    if (JSON.stringify(first) !== JSON.stringify(second) || await snapshot() !== before || await boundary() !== true) throw new Error();
    const secret = { databaseUrl: first.DATABASE_URL, databaseSsl: first.DATABASE_SSL, databaseSslCa: first.DATABASE_SSL_CA,
      databaseSslCaFile: first.DATABASE_SSL_CA_FILE, developerKeyPepper: first.DEVELOPER_API_KEY_PEPPER || first.JWT_SECRET,
      databaseIdentity: expected };
    await output(secret);
    if (JSON.stringify(first) !== JSON.stringify(selectEnvironment(await environment())) ||
        await snapshot() !== before || await boundary() !== true) throw new Error();
    return true;
  } catch { throw new Error('Capture unavailable'); }
}

// Keep the tentative object within this process until capture has finished all
// checks. The supervisor must contain the process and impose an outer deadline.
// JavaScript does not guarantee that discarded strings are erased from memory.
async function captureInMemory(input) {
  if (!input || Object.hasOwn(input, 'output')) throw new Error('Capture unavailable');
  let tentative;
  try {
    await capture({ ...input, output: async value => { tentative = value; } });
    return tentative;
  } finally {
    tentative = undefined;
  }
}

function privatePipeOutput(fd) {
  if (!Number.isSafeInteger(fd) || fd < 3 || fd > 1024 || !fs.fstatSync(fd).isFIFO()) throw new Error('Private pipe required');
  return async value => {
    const data = Buffer.from(JSON.stringify(value));
    if (data.length > 65536) throw new Error('Capture unavailable');
    let offset = 0;
    while (offset < data.length) {
      const written = fs.writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) throw new Error('Capture unavailable');
      offset += written;
    }
  };
}

module.exports = { capture, captureInMemory, privatePipeOutput };

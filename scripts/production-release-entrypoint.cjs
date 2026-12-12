'use strict';

// Request construction is separate from the command entrypoint so that the
// database identity and effective runtime environment cannot come from CI.
const fs = require('node:fs');
const path = require('node:path');
const { assertExplicitDatabaseTarget } = require('./production-deploy-preflight.cjs');

const LOCK_ROOT = '/root/getprio-runtime-lock';
const BASELINE = path.join(LOCK_ROOT, 'production-database-baseline.json');
const decimal = (value) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function readBaseline(file = BASELINE, owner = 0) {
  const directory = path.dirname(file), info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== owner || (info.mode & 0o077) !== 0 || fs.realpathSync(directory) !== directory) throw new Error('Unsafe database baseline directory');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== owner || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > 4096) throw new Error('Unsafe database baseline');
    const raw = fs.readFileSync(fd, 'utf8').trim();
    const baseline = JSON.parse(raw);
    if (!exactKeys(baseline, ['clusterId', 'databaseId', 'roleId']) || !Object.values(baseline).every(decimal) || JSON.stringify(baseline) !== raw) throw new Error('Invalid database baseline');
    return baseline;
  } finally { fs.closeSync(fd); }
}

function buildRequest({ id, target, digest, lockFd, old, current, inherited, parse, baseline }) {
  if (!/^[a-f0-9]{24}$/.test(id || '') || !/^[a-f0-9]{40}$/.test(target || '') ||
      !/^[a-f0-9]{40}$/.test(old || '') || !/^[a-f0-9]{64}$/.test(digest || '') ||
      !Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024 || typeof parse !== 'function' ||
      !current || !inherited || !exactKeys(baseline, ['clusterId', 'databaseId', 'roleId']) ||
      !Object.values(baseline).every(decimal)) throw new Error('Invalid release inputs');
  const database = { ca: current.DATABASE_SSL_CA || '', caFile: current.DATABASE_SSL_CA_FILE || '',
    ssl: current.DATABASE_SSL || 'false', url: current.DATABASE_URL || '' };
  if (!Object.values(database).every((value) => typeof value === 'string')) throw new Error('Invalid database configuration');
  if (!['true', 'false'].includes(database.ssl)) throw new Error('Invalid database configuration');
  assertExplicitDatabaseTarget(database.url, [current, inherited]);
  return {
    context: { root: '/var/www/getprio', stage: path.join(LOCK_ROOT, 'static-stage.' + id), state: path.join(LOCK_ROOT, 'static-state.' + id) },
    lockFd, parse, candidateRoot: '/var/www/getprio', candidateInherited: inherited,
    old, target, expectedStaticDigest: digest, schemaRequest: { database, expected: baseline, id },
  };
}

// This module deliberately has no executable release command until the host
// installation verifies the complete runtime/dependency closure.
module.exports = { readBaseline, buildRequest };

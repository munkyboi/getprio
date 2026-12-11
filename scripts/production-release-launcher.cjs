'use strict';

// This helper is deliberately unmounted. The caller must authenticate the PM2
// inherited environment and keep writers frozen throughout the release.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const preflight = require('./production-deploy-preflight.cjs');
const staticTransaction = require('./production-static-transaction.cjs');

function readProtectedFile(file, rootUid, parse) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== rootUid || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > 1024 * 1024) throw new Error('Unsafe environment file');
    return parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}

function measureEffectiveEnvironment(root, inherited, parse, rootUid = 0) {
  if (!path.isAbsolute(root) || typeof parse !== 'function' || !inherited || typeof inherited !== 'object' || Array.isArray(inherited)) throw new Error('Invalid environment measurement');
  // The caller must separately authenticate ancestors and pin the dotenv parser.
  for (const directory of [root, path.join(root, 'backend')]) {
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== rootUid || (info.mode & 0o022) !== 0 || fs.realpathSync(directory) !== directory) throw new Error('Unsafe environment directory');
  }
  const names = ['.env', 'backend/.env', '.env.local', 'backend/.env.local'];
  const values = names.map((name) => readProtectedFile(path.join(root, name), rootUid, parse));
  return preflight.effectiveEnvironment(inherited, values);
}
function pm2InheritedEnvironment(rows) {
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.name !== 'getprio-api') throw new Error('PM2 identity mismatch');
  const app = rows[0], meta = app.pm2_env;
  if (!meta || meta.pm_cwd !== '/var/www/getprio' || meta.pm_exec_path !== '/usr/bin/bash' ||
      JSON.stringify(meta.args) !== JSON.stringify(['-c', 'npm --workspace backend run start']) ||
      meta.status !== 'online' || !Number.isSafeInteger(app.pid) || app.pid <= 0 ||
      !meta.env || typeof meta.env !== 'object' || Array.isArray(meta.env)) throw new Error('PM2 identity mismatch');
  return Object.fromEntries(Object.entries(meta.env).filter(([, value]) => typeof value === 'string'));
}

// Read only. Executable/module closure and writer freeze must be authenticated
// by the caller before this function is connected to an active release.
function capturePm2Environment(spawn = spawnSync) {
  const result = spawn('/usr/lib/node_modules/pm2/bin/pm2', ['jlist'], {
    env: { PATH: '/usr/bin:/bin', HOME: '/root', PM2_HOME: '/root/.pm2' },
    encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== 'string') throw new Error('PM2 snapshot unavailable');
  return pm2InheritedEnvironment(JSON.parse(result.stdout));
}

function captureCurrentEnvironment(root, parse, spawn = spawnSync, rootUid = 0) {
  return measureEffectiveEnvironment(root, capturePm2Environment(spawn), parse, rootUid);
}

// This read-only inspection cannot authorize a release. The trusted caller must
// authenticate the executable/parser closure and freeze all non-locking writers.
function makeInspector(verify, capture, check) {
  return (context, lockFd, parse) => {
    verify(context, lockFd);
    const current = capture('/var/www/getprio', parse);
    check(current);
    return 'verified-current-configuration';
  };
}
const inspectLocked = makeInspector(staticTransaction.verifyProductionBoundary, captureCurrentEnvironment, preflight.assertLegacyConfig);

// The trusted caller must derive both snapshots from authenticated inputs and
// prove the restart uses the candidate snapshot. This check alone does not
// authorize a release.
function makeCandidateInspector(verify, before, after, checkLegacy, checkOAuth) {
  return (context, lockFd) => {
    verify(context, lockFd);
    const current = before();
    const candidate = after();
    checkLegacy(candidate);
    checkOAuth(current, candidate);
    return 'verified-candidate-configuration';
  };
}

function inspectCandidateLocked(context, lockFd, parse, candidateRoot, candidateInherited) {
  return makeCandidateInspector(
    staticTransaction.verifyProductionBoundary,
    () => captureCurrentEnvironment('/var/www/getprio', parse),
    () => measureEffectiveEnvironment(candidateRoot, candidateInherited, parse),
    preflight.assertLegacyConfig,
    preflight.assertOAuthConfigPreserved,
  )(context, lockFd);
}

// No release is permitted until artifact provenance, candidate configuration,
// database identity and runtime-lock integration are connected and verified.
function release() { throw new Error('Release integration incomplete'); }
module.exports = { measureEffectiveEnvironment, pm2InheritedEnvironment, capturePm2Environment, captureCurrentEnvironment, makeInspector, inspectLocked, makeCandidateInspector, inspectCandidateLocked, release };

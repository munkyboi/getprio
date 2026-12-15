'use strict';

// This helper is deliberately unmounted. The caller must authenticate the PM2
// inherited environment and keep writers frozen throughout the release.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const preflight = require('./production-deploy-preflight.cjs');
const staticTransaction = require('./production-static-transaction.cjs');
const coordinator = require('./production-release-coordinator.cjs');
const backendBridge = require('./production-backend-bridge.cjs');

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

function verifyStagedSource(lockFd, id, old, target, spawn = spawnSync) {
  if (!Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024 ||
      !/^[a-f0-9]{24}$/.test(id || '') || !/^[a-f0-9]{40}$/.test(old || '') || !/^[a-f0-9]{40}$/.test(target || '')) throw new Error('Invalid staged source request');
  const descriptors = Array.from({ length: lockFd + 1 }, () => 'ignore');
  descriptors[0] = 'pipe'; descriptors[1] = 'pipe'; descriptors[2] = 'ignore'; descriptors[lockFd] = lockFd;
  const result = spawn('/usr/bin/python3', ['-I', '/root/getprio-runtime-lock/production-stage-verifier.py'], {
    input: JSON.stringify({ id, old, new: target }), encoding: 'utf8', timeout: 120000, maxBuffer: 1024,
    env: { PATH: '/usr/bin:/bin', HOME: '/root', GETPRIO_RUNTIME_LOCK_FD: String(lockFd) }, stdio: descriptors,
  });
  if (result.error || result.signal || result.status !== 0 || result.stdout !== 'verified\n') throw new Error('Staged source verification unavailable');
  return 'verified';
}

// The caller must first authenticate the staged schema script, dependency
// closure, database baseline and secret-free runtime boundary. This bridge is
// deliberately unmounted and is not a release authorization.
function verifySchemaChild(id, request, spawn = spawnSync) {
  if (!/^[a-f0-9]{24}$/.test(id || '') || !request || request.id !== id) throw new Error('Invalid schema request');
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > 65536) throw new Error('Invalid schema request');
  const program = '/var/www/getprio/backend/.release-schema.' + id + '/scripts/production-schema-check.cjs';
  const result = spawn('/usr/bin/setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', '/usr/bin/node', program], {
    input, encoding: 'utf8', timeout: 20000, maxBuffer: 1024,
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.error || result.signal || result.status !== 0 || result.stdout !== 'OK\n') throw new Error('Schema verification unavailable');
  return 'verified';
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

// The caller must bind both commit IDs and the candidate configuration to the
// trusted release request and keep writers frozen; this is not authorization.
function inspectSourceAndCandidateLocked({ context, lockFd, parse, candidateRoot, candidateInherited, old, target, schemaRequest }) {
  staticTransaction.verifyProductionBoundary(context, lockFd);
  const match = /^static-stage\.([a-f0-9]{24})$/.exec(path.basename(context.stage));
  if (!match) throw new Error('Invalid staged source request');
  verifyStagedSource(lockFd, match[1], old, target);
  inspectCandidateLocked(context, lockFd, parse, candidateRoot, candidateInherited);
  verifySchemaChild(match[1], schemaRequest);
  staticTransaction.verifyProductionBoundary(context, lockFd);
  return 'verified-release-preflight';
}

// A verified caller must bind commits, staged configuration, parser/module
// closure and database baseline to the actual deployment request and freeze
// non-cooperating writers. This function is unmounted and not an authorization.
function makeTransaction({ preflightCheck, capture, measure, inventory, prepare, backendPrepare, makeBackend, apply }) {
  return (request) => {
    const { context, lockFd, parse, candidateRoot, candidateInherited, expectedStaticDigest } = request;
    const match = /^static-stage\.([a-f0-9]{24})$/.exec(path.basename(context?.stage || ''));
    if (!match || !/^[a-f0-9]{64}$/.test(expectedStaticDigest || '')) throw new Error('Invalid transaction request');
    preflightCheck(request);
    const current = capture('/var/www/getprio', parse);
    const candidate = measure(candidateRoot, candidateInherited, parse);
    const digest = crypto.createHash('sha256').update(JSON.stringify(inventory(context))).digest('hex');
    if (digest !== expectedStaticDigest) throw new Error('Static artifact digest changed; retain pending state');
    const anchor = prepare({ context, lockFd, inventoryDigest: digest, effectiveBefore: current, effectiveAfter: candidate });
    const backendAnchor = backendPrepare('prepare', { lockFd, id: match[1], target: request.target });
    return apply({ context, lockFd, anchor, backend: makeBackend({ lockFd, id: match[1], anchor: backendAnchor }) });
  };
}
const runTransaction = makeTransaction({ preflightCheck: inspectSourceAndCandidateLocked, capture: captureCurrentEnvironment,
  measure: measureEffectiveEnvironment, inventory: staticTransaction.stagedInventory, prepare: coordinator.prepare,
  backendPrepare: backendBridge.invoke, makeBackend: backendBridge.backendAdapter, apply: coordinator.apply });

// The caller authenticates the request and all executable/staging closures.
// The receiver consumes the archive directly from stdin while the caller keeps
// the inherited lock, so large artifacts are not buffered in this process.
function makeUploadTransaction(spawn, transaction) {
  return (request) => {
    const { context, lockFd, target, expectedStaticDigest } = request;
    const match = /^static-stage\.([a-f0-9]{24})$/.exec(path.basename(context?.stage || ''));
    if (!match || !Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024 ||
        !/^[a-f0-9]{40}$/.test(target || '') || !/^[a-f0-9]{64}$/.test(expectedStaticDigest || '')) throw new Error('Invalid upload request');
    const descriptors = Array.from({ length: lockFd + 1 }, () => 'ignore');
    descriptors[0] = 0; descriptors[1] = 'pipe'; descriptors[2] = 'ignore'; descriptors[lockFd] = lockFd;
    const result = spawn('/usr/bin/python3', ['-I', '/root/getprio-runtime-lock/production-static-stage.py', match[1], target, expectedStaticDigest], {
      env: { PATH: '/usr/bin:/bin', HOME: '/root', GETPRIO_RUNTIME_LOCK_FD: String(lockFd) },
      encoding: 'utf8', timeout: 190000, maxBuffer: 1024, stdio: descriptors,
    });
    if (result.error || result.signal || result.status !== 0 || result.stdout !== 'verified\n') throw new Error('Static upload unavailable; retain pending state');
    return transaction(request);
  };
}
const uploadTransaction = makeUploadTransaction(spawnSync, runTransaction);

// Both materializers and the transaction inherit the same writer lock. The
// public release entrypoint remains held until its trusted inputs are bound.
function makeSourceUploadTransaction(spawn, upload) {
  return (request) => {
    const { context, lockFd, target, expectedStaticDigest } = request;
    const match = /^static-stage\.([a-f0-9]{24})$/.exec(path.basename(context?.stage || ''));
    if (!match || context.stage !== '/root/getprio-runtime-lock/static-stage.' + match[1] ||
        !Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024 ||
        !/^[a-f0-9]{40}$/.test(target || '') || !/^[a-f0-9]{64}$/.test(expectedStaticDigest || '')) throw new Error('Invalid source stage request');
    const descriptors = Array.from({ length: lockFd + 1 }, () => 'ignore');
    descriptors[1] = 'pipe'; descriptors[lockFd] = lockFd;
    const result = spawn('/usr/bin/python3', ['-I', '/root/getprio-runtime-lock/production-source-stage.py', match[1], target], {
      env: { PATH: '/usr/bin:/bin', HOME: '/root', GETPRIO_RUNTIME_LOCK_FD: String(lockFd) },
      encoding: 'utf8', timeout: 190000, maxBuffer: 1024, stdio: descriptors,
    });
    if (result.error || result.signal || result.status !== 0 || result.stdout !== 'verified\n') throw new Error('Source staging unavailable; retain pending state');
    return upload(request);
  };
}
const sourceUploadTransaction = makeSourceUploadTransaction(spawnSync, uploadTransaction);

// No release is permitted until artifact provenance, candidate configuration,
// database identity and runtime-lock integration are connected and verified.
function release() { throw new Error('Release integration incomplete'); }
module.exports = { measureEffectiveEnvironment, pm2InheritedEnvironment, capturePm2Environment, captureCurrentEnvironment, verifyStagedSource, verifySchemaChild, makeInspector, inspectLocked, makeCandidateInspector, inspectCandidateLocked, inspectSourceAndCandidateLocked, makeTransaction, runTransaction, makeUploadTransaction, uploadTransaction, makeSourceUploadTransaction, sourceUploadTransaction, release };

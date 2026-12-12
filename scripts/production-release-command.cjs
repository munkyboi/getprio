'use strict';

// The system interpreter, libraries and externally frozen writers remain a
// deployment installation precondition. No workflow invokes this command yet.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const LOCK = '/root/getprio-runtime-lock';
const ROOT = '/var/www/getprio';
const MACHINE = 'a1644e17f16f3cb9b6ee4de5b90a0132ddb461137949c9493d3168d5ce489e94';
const WORKSPACES = ['backend', 'developer-portal', 'frontend', 'platform-dashboard'].map((name) => path.join(ROOT, name));
const PROGRAMS = ['production-release-bootstrap.py', 'production-release-command.cjs', 'production-release-entrypoint.cjs', 'production-release-launcher.cjs',
  'production-runtime-closure.cjs', 'production-deploy-preflight.cjs', 'production-static-transaction.cjs',
  'production-release-coordinator.cjs', 'production-backend-bridge.cjs', 'production-backend-adapter.py',
  'production-release-pm2.py', 'production-source-stage.py', 'production-static-stage.py',
  'production-stage-verifier.py', 'maintenance-622-bounded.py', 'getprio-runtime-lock.py'];
const BOOTSTRAP_MODULES = PROGRAMS.slice(0, 9);

function verifyBootstrapChain(fd) {
  const opened = fs.fstatSync(fd), named = fs.lstatSync(path.join(LOCK, 'production-runtime-baseline.json'));
  if (!opened.isFile() || !named.isFile() || named.isSymbolicLink() || opened.uid !== 0 || named.uid !== 0 ||
      opened.nlink !== 1 || named.nlink !== 1 || (opened.mode & 0o777) !== 0o600 || (named.mode & 0o777) !== 0o600 ||
      opened.dev !== named.dev || opened.ino !== named.ino || opened.size > 64 * 1024 * 1024) throw new Error('Bootstrap required');
  const buffer = Buffer.alloc(opened.size);
  if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== buffer.length) throw new Error('Bootstrap baseline changed');
  const records = JSON.parse(buffer.toString('utf8'));
  if (!Array.isArray(records)) throw new Error('Invalid bootstrap baseline');
  for (const name of BOOTSTRAP_MODULES) {
    const file = path.join(LOCK, name), matches = records.filter((record) => record && record.path === file);
    if (matches.length !== 1) throw new Error('Bootstrap module unavailable');
    const fileFd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const info = fs.fstatSync(fileFd), record = matches[0];
      if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o022) || info.size > 4 * 1024 * 1024 ||
          record.type !== 'file' || record.links !== 1 || record.size !== info.size || record.mode !== (info.mode & 0o777) ||
          record.sha256 !== crypto.createHash('sha256').update(fs.readFileSync(fileFd)).digest('hex')) throw new Error('Bootstrap module changed');
    } finally { fs.closeSync(fileFd); }
  }
}

function fixedRoots() {
  return [path.join(ROOT, 'node_modules'), '/usr/lib/node_modules/npm', '/usr/lib/node_modules/pm2',
    path.join(ROOT, 'package.json'), path.join(ROOT, 'package-lock.json'), path.join(ROOT, 'backend/package.json'),
    ...['developer-portal', 'frontend', 'platform-dashboard'].map((name) => path.join(ROOT, name, 'package.json')),
    path.join(ROOT, 'tsconfig.base.json'), path.join(ROOT, 'backend/tsconfig.json'),
    ...PROGRAMS.map((file) => path.join(LOCK, file)),
    ...['/usr/bin/node', '/usr/bin/python3', '/usr/bin/git', '/usr/bin/setpriv', '/usr/bin/bash'].map((file) => fs.realpathSync(file))];
}

function protectedRecords() {
  const file = path.join(LOCK, 'production-runtime-baseline.json');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size > 64 * 1024 * 1024) throw new Error('Unsafe runtime baseline');
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!Array.isArray(value)) throw new Error('Invalid runtime baseline');
    return value;
  } finally { fs.closeSync(fd); }
}

function protectedOldCommit(file = path.join(LOCK, 'production-source-baseline.json'), owner = 0) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== owner || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size > 256) throw new Error('Unsafe source baseline');
    const raw = fs.readFileSync(fd, 'utf8').trim(), value = JSON.parse(raw);
    if (!value || Object.keys(value).length !== 1 || !/^[a-f0-9]{40}$/.test(value.commit || '') || JSON.stringify(value) !== raw) throw new Error('Invalid source baseline');
    return value.commit;
  } finally { fs.closeSync(fd); }
}

function verifyBoundary(lockFd) {
  if (process.geteuid() !== 0 || !Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024) throw new Error('Locked root required');
  for (const directory of ['/', '/root', LOCK, '/var', '/var/www', ROOT]) {
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || (info.mode & (directory === LOCK ? 0o077 : 0o022))) throw new Error('Unsafe host directory');
  }
  const machineFd = fs.openSync('/etc/machine-id', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(machineFd);
    if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o022) || info.size > 128 ||
        crypto.createHash('sha256').update(fs.readFileSync(machineFd)).digest('hex') !== MACHINE) throw new Error('Host mismatch');
  } finally { fs.closeSync(machineFd); }
  const opened = fs.fstatSync(lockFd), named = fs.lstatSync(path.join(LOCK, 'writer.lock'));
  if (!opened.isFile() || !named.isFile() || named.isSymbolicLink() || opened.uid !== 0 || named.uid !== 0 ||
      opened.nlink !== 1 || named.nlink !== 1 || (opened.mode & 0o777) !== 0o600 || (named.mode & 0o777) !== 0o600 ||
      opened.dev !== named.dev || opened.ino !== named.ino) throw new Error('Lock mismatch');
  const locks = [...fs.readFileSync(`/proc/self/fdinfo/${lockFd}`, 'utf8').matchAll(/^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s+0\s+EOF\s*$/gm)];
  if (locks.length !== 1 || BigInt(locks[0][1]) !== BigInt(opened.ino)) throw new Error('Exclusive lock required');
  for (const [name, expected] of [['installation.complete', 'getprio-runtime-lock-v1\n'], ['operation.pending', null]]) {
    const fd = fs.openSync(path.join(LOCK, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size > 1024 || (expected !== null && fs.readFileSync(fd, 'utf8') !== expected)) throw new Error('Lock marker mismatch');
    } finally { fs.closeSync(fd); }
  }
  if (fs.existsSync(path.join(LOCK, 'installation.pending'))) throw new Error('Installation incomplete');
}

function verifyTarget(target, spawn = spawnSync) {
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
  const git = (args) => {
    const result = spawn('/usr/bin/git', ['-C', ROOT, '-c', 'core.fsmonitor=false', ...args], { env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== 'string') throw new Error('Git state unavailable');
    return result.stdout.trim();
  };
  if (git(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']) !== target) throw new Error('Target ref unavailable');
}

function verifyLiveSource(lockFd, id, old, target, spawn = spawnSync) {
  if (!Number.isSafeInteger(lockFd) || lockFd < 3 || lockFd > 1024 || !/^[a-f0-9]{24}$/.test(id || '') ||
      !/^[a-f0-9]{40}$/.test(old || '') || !/^[a-f0-9]{40}$/.test(target || '')) throw new Error('Invalid live source request');
  const descriptors = Array.from({ length: lockFd + 1 }, () => 'ignore');
  descriptors[0] = 'pipe'; descriptors[1] = 'pipe'; descriptors[lockFd] = lockFd;
  const result = spawn('/usr/bin/python3', ['-I', path.join(LOCK, 'production-stage-verifier.py'), '--verify-live'], {
    input: JSON.stringify({ id, old, new: target }), env: { PATH: '/usr/bin:/bin', HOME: '/root', GETPRIO_RUNTIME_LOCK_FD: String(lockFd) },
    encoding: 'utf8', timeout: 120000, maxBuffer: 1024, stdio: descriptors,
  });
  if (result.error || result.signal || result.status !== 0 || result.stdout !== 'verified\n') throw new Error('Live source verification unavailable; retain pending state');
}

function advanceSourceBaseline(id, old, target, directory = LOCK, owner = 0) {
  if (!/^[a-f0-9]{24}$/.test(id || '') || !/^[a-f0-9]{40}$/.test(old || '') || !/^[a-f0-9]{40}$/.test(target || '')) throw new Error('Invalid source baseline request');
  const dir = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(dir);
    if (!info.isDirectory() || info.uid !== owner || (info.mode & 0o777) !== 0o700) throw new Error('Unsafe source baseline directory');
    const base = `/proc/self/fd/${dir}`, current = `${base}/production-source-baseline.json`, temporary = `${base}/.production-source-baseline.${id}.tmp`;
    if (protectedOldCommit(current, owner) !== old) throw new Error('Source baseline changed');
    const file = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.fchmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify({ commit: target })); fs.fsyncSync(file); }
    finally { fs.closeSync(file); }
    if (protectedOldCommit(current, owner) !== old) throw new Error('Source baseline changed');
    fs.renameSync(temporary, current);
    fs.fsyncSync(dir);
  } finally { fs.closeSync(dir); }
}

function makeCommand(deps) {
  return ({ id, target, digest, lockFd }) => {
    if (!/^[a-f0-9]{24}$/.test(id || '') || !/^[a-f0-9]{40}$/.test(target || '') || !/^[a-f0-9]{64}$/.test(digest || '')) throw new Error('Invalid request');
    deps.boundary(lockFd);
    deps.verifyClosure();
    const parse = deps.loadParser();
    const baseline = deps.baseline();
    deps.verifyTarget(target);
    const old = deps.expectedOld();
    const inherited = deps.inherited();
    const current = deps.current(inherited, parse);
    const request = require('./production-release-entrypoint.cjs').buildRequest({ id, target, digest, lockFd, old, current, inherited, parse, baseline });
    const result = deps.release(request);
    if (result !== 'released') throw new Error('Release outcome unavailable; retain pending state');
    deps.boundary(lockFd);
    deps.verifyLive(lockFd, id, old, target);
    deps.advance(id, old, target);
    return result;
  };
}

function command(args, bootstrapFd) {
  verifyBootstrapChain(bootstrapFd);
  const entry = require('./production-release-entrypoint.cjs');
  const launcher = require('./production-release-launcher.cjs');
  const closure = require('./production-runtime-closure.cjs');
  return makeCommand({ boundary: verifyBoundary, verifyClosure: () => closure.assertMatches(fixedRoots(), protectedRecords(), 0, WORKSPACES),
    baseline: entry.readBaseline, verifyTarget, expectedOld: protectedOldCommit, inherited: launcher.capturePm2Environment,
    current: (inherited, parse) => launcher.measureEffectiveEnvironment(ROOT, inherited, parse),
    loadParser: () => require('/var/www/getprio/node_modules/dotenv').parse,
    release: launcher.sourceUploadTransaction, verifyLive: verifyLiveSource, advance: advanceSourceBaseline })(args);
}

if (require.main === module) {
  try {
    if (process.argv.length !== 5 || !/^[0-9]+$/.test(process.env.GETPRIO_BOOTSTRAP_FD || '')) throw new Error('Bootstrap required');
    const bootstrapFd = Number(process.env.GETPRIO_BOOTSTRAP_FD);
    if (!Number.isSafeInteger(bootstrapFd) || bootstrapFd < 3 || bootstrapFd > 1024) throw new Error('Bootstrap required');
    const result = command({ id: process.argv[2], target: process.argv[3], digest: process.argv[4], lockFd: Number(process.env.GETPRIO_RUNTIME_LOCK_FD) }, bootstrapFd);
    if (result !== 'released') throw new Error('Release unavailable');
    process.stdout.write('released\n');
  } catch {
    console.error('Protected release unavailable; retain pending state');
    process.exitCode = 1;
  }
}
module.exports = { fixedRoots, protectedRecords, protectedOldCommit, verifyBoundary, verifyTarget, verifyLiveSource, advanceSourceBaseline, makeCommand, verifyBootstrapChain, command };

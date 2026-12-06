'use strict';

// Called only by a trusted runtime-lock child with a verified backend adapter.
// This module supplies no CLI and does not itself establish artifact provenance,
// daemon quiescence, or an effective-environment source.
const fs = require('node:fs');
const crypto = require('node:crypto');
const staticTransaction = require('./production-static-transaction.cjs');
const preflight = require('./production-deploy-preflight.cjs');

function marker(state, name) {
  if (!/^[a-z-]+$/.test(name)) throw new Error('Invalid release phase');
  const dir = fs.openSync(state, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(dir);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o777) !== 0o700) throw new Error('Unsafe release state');
    const file = fs.openSync(`/proc/self/fd/${dir}/release-${name}`, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.fchmodSync(file, 0o600); fs.writeFileSync(file, '1\n'); fs.fsyncSync(file); }
    finally { fs.closeSync(file); }
    fs.fsyncSync(dir);
  } finally { fs.closeSync(dir); }
}

function verifyAnchor(ctx, anchor) {
  if (!/^[a-f0-9]{64}$/.test(anchor || '')) throw new Error('Static anchor required');
  const dir = fs.openSync(ctx.state, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const directory = fs.fstatSync(dir);
    if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o777) !== 0o700) throw new Error('Unsafe release state');
    const file = fs.openSync(`/proc/self/fd/${dir}/manifest`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const info = fs.fstatSync(file);
      if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size > 8 * 1024 * 1024) throw new Error('Unsafe static manifest');
      if (crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== anchor) throw new Error('Static anchor mismatch');
    } finally { fs.closeSync(file); }
  } finally { fs.closeSync(dir); }
}

function prepare({ context, lockFd, inventoryDigest, effectiveBefore, effectiveAfter }) {
  staticTransaction.verifyProductionBoundary(context, lockFd);
  preflight.assertLegacyConfig(effectiveAfter);
  preflight.assertOAuthConfigPreserved(effectiveBefore, effectiveAfter);
  const anchor = staticTransaction.prepareProduction(context, lockFd, inventoryDigest);
  marker(context.state, 'prepared');
  // The caller must independently retain this anchor before starting apply.
  return anchor;
}

function apply({ context, lockFd, anchor, backend }) {
  staticTransaction.verifyProductionBoundary(context, lockFd);
  verifyAnchor(context, anchor);
  if (!backend || typeof backend.apply !== 'function' || typeof backend.recoverStopped !== 'function' || typeof backend.verifyRecovered !== 'function') throw new Error('Verified backend adapter required');
  marker(context.state, 'static-publishing');
  try {
    staticTransaction.publishProduction(context, lockFd, anchor);
  } catch (error) {
    // Recovery validates every target and refuses foreign or partial data.
    marker(context.state, 'static-recovering');
    staticTransaction.recoverProduction(context, lockFd, anchor);
    marker(context.state, 'static-recovered');
    throw new Error('Static publication failed; retain pending state', { cause: error });
  }
  marker(context.state, 'backend-applying');
  const outcome = backend.apply(); // Exceptions imply unknown daemon outcome: HOLD.
  if (outcome === 'ready') {
    marker(context.state, 'complete');
    return 'released';
  }
  if (outcome !== 'failed-stopped' && outcome !== 'recovered') throw new Error('Backend outcome uncertain; retain pending state');
  if (outcome === 'failed-stopped') {
    marker(context.state, 'backend-recovering');
    backend.recoverStopped();
  }
  marker(context.state, 'static-recovering');
  staticTransaction.recoverProduction(context, lockFd, anchor);
  if (backend.verifyRecovered() !== true) throw new Error('Recovery verification failed; retain pending state');
  marker(context.state, 'recovered');
  throw new Error('Release failed; known-state recovery completed, pending retained');
}

module.exports = { prepare, apply };

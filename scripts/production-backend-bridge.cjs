'use strict';

// The caller must be the reviewed root supervisor and verify the complete
// executable/module closure before invoking this bridge. Timeouts are unknown.
const { spawnSync } = require('node:child_process');
const PYTHON = '/usr/bin/python3';
const PROGRAM = '/root/getprio-runtime-lock/production-backend-adapter.py';
const PREFIX = '/var/www/getprio/backend/.release-state.';

function invoke(operation, { lockFd, id, anchor, target }, spawn = spawnSync) {
  if (!['prepare', 'apply', 'verify-recovered'].includes(operation) ||
      !Number.isInteger(lockFd) || lockFd < 3 || lockFd > 1024 || !/^[a-f0-9]{24}$/.test(id || '') ||
      (operation !== 'prepare' && !/^[a-f0-9]{64}$/.test(anchor || '')) ||
      (operation === 'prepare' && (anchor !== undefined || !/^[a-f0-9]{40}$/.test(target || ''))) ||
      (operation !== 'prepare' && target !== undefined)) throw new Error('Invalid backend request');
  const input = JSON.stringify({ operation, state: PREFIX + id, ...(anchor === undefined ? {} : { anchor }), ...(target === undefined ? {} : { target }) });
  const descriptors = Array.from({ length: lockFd + 1 }, () => 'ignore');
  descriptors[0] = 'pipe'; descriptors[1] = 'pipe'; descriptors[2] = 'ignore'; descriptors[lockFd] = lockFd;
  const result = spawn(PYTHON, ['-I', PROGRAM], {
    input, encoding: 'utf8', timeout: 300000, maxBuffer: 1024,
    env: { PATH: '/usr/bin:/bin', HOME: '/root', PM2_HOME: '/root/.pm2', GETPRIO_RUNTIME_LOCK_FD: String(lockFd) },
    stdio: descriptors,
  });
  if (result.error || result.signal || result.status !== 0) throw new Error('Backend outcome uncertain; retain pending state');
  const output = result.stdout;
  if (typeof output !== 'string' || !output.endsWith('\n')) throw new Error('Invalid backend response');
  const value = output.slice(0, -1);
  let valid;
  if (operation === 'prepare') valid = /^[a-f0-9]{64}$/.test(value);
  else if (operation === 'apply') valid = ['released', 'recovered'].includes(value);
  else valid = value === 'verified';
  if (!valid) {
    throw new Error('Invalid backend response');
  }
  return value;
}

function backendAdapter(options, spawn = spawnSync) {
  return {
    apply: () => invoke('apply', options, spawn) === 'released' ? 'ready' : 'recovered',
    recoverStopped: () => { throw new Error('Backend stopped recovery requires an operator'); },
    verifyRecovered: () => invoke('verify-recovered', options, spawn) === 'verified',
  };
}

module.exports = { invoke, backendAdapter };

'use strict';

// Namespace lifecycle primitive. The trusted installer must provide the lock,
// verify executable provenance, and retain ownership evidence before use.
// This module intentionally has no host CLI or automatic deletion path.
const { execFileSync } = require('node:child_process');
const IP = '/usr/sbin/ip';

function nameIsAllowed(name) {
  return typeof name === 'string' && /^getprio-sandbox(?:-test-[a-f0-9]{16})?$/.test(name);
}

function systemRunner(args) {
  return execFileSync(IP, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 65536,
    env: { PATH: '/usr/sbin:/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
}

function parseArray(text) {
  const result = JSON.parse(text);
  if (!Array.isArray(result)) throw new Error('Invalid namespace evidence');
  return result;
}

function verifyNamespace(name, run = systemRunner) {
  if (!nameIsAllowed(name) || typeof run !== 'function') throw new Error('Invalid sandbox namespace');
  const links = parseArray(run(['-j', '-n', name, 'link', 'show']));
  if (links.length !== 1 || links[0].ifname !== 'lo' || !Array.isArray(links[0].flags) || !links[0].flags.includes('UP')) {
    throw new Error('Sandbox network is not isolated');
  }
  for (const family of ['-4', '-6']) {
    const routes = parseArray(run(['-j', family, '-n', name, 'route', 'show', 'table', 'all']));
    const allowed = family === '-4' ? ['127.0.0.0/8', '127.0.0.1', '127.255.255.255'] : ['::1'];
    if (routes.some((route) => route.dev !== 'lo' || route.table !== 'local' || route.protocol !== 'kernel' ||
        !['local', 'broadcast'].includes(route.type) || !allowed.includes(route.dst))) {
      throw new Error('Sandbox network is not isolated');
    }
    const rules = parseArray(run(['-j', family, '-n', name, 'rule', 'show']));
    const expected = family === '-4' ? [[0, 'local'], [32766, 'main'], [32767, 'default']] : [[0, 'local'], [32766, 'main']];
    if (rules.length !== expected.length || rules.some((rule, index) =>
      Object.keys(rule).length !== 3 || !['priority', 'src', 'table'].every((key) => Object.hasOwn(rule, key)) || rule.src !== 'all' ||
      rule.priority !== expected[index][0] || rule.table !== expected[index][1])) throw new Error('Sandbox network is not isolated');
  }
  return true;
}

function createNamespace(name, run = systemRunner) {
  if (!nameIsAllowed(name) || typeof run !== 'function') throw new Error('Invalid sandbox namespace');
  // `ip netns add` fails if the name exists. Never replace an existing namespace.
  run(['netns', 'add', name]);
  // On any subsequent error retain the namespace for operator inspection.
  run(['-n', name, 'link', 'set', 'lo', 'up']);
  return verifyNamespace(name, run);
}

module.exports = { createNamespace, verifyNamespace };

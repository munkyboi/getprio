'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('production uses a single authenticated release transport', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/deploy-digitalocean.yml'), 'utf8');
  const release = workflow.indexOf('      - name: Fetch and release under the runtime lock');
  assert.ok(release > 0);
  assert.equal(workflow.indexOf('      - name: Fetch and release under the runtime lock', release + 1), -1);
  assert.doesNotMatch(workflow, /Hold until locked transport and release are integrated/);
  const step = workflow.slice(release);
  assert.match(step, /DO_SSH_HOST_FINGERPRINT/);
  assert.match(step, /fingerprint.*==.*DO_SSH_HOST_FINGERPRINT/);
  assert.match(step, /StrictHostKeyChecking=yes/);
  assert.match(step, /production-fetch-remote\.py/);
  assert.match(step, /git bundle create/);
  assert.match(step, /set -euo pipefail/);
});

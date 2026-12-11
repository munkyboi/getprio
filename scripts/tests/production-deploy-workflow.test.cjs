'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('production transport pins host and remains held before the old deploy', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/deploy-digitalocean.yml'), 'utf8');
  const transfer = workflow.indexOf('      - name: Transfer static bundle under the runtime lock');
  const hold = workflow.indexOf('      - name: Hold until locked transport and release are integrated');
  const deploy = workflow.indexOf('      - name: Deploy over SSH');
  assert.ok(hold > 0 && hold < transfer && transfer < deploy);
  const step = workflow.slice(transfer, deploy);
  assert.match(step, /DO_SSH_HOST_FINGERPRINT/);
  assert.match(step, /fingerprint.*==.*DO_SSH_HOST_FINGERPRINT/);
  assert.match(step, /StrictHostKeyChecking=yes/);
  assert.match(step, /getprio-runtime-lock\.py/);
  assert.match(step, /production-static-stage\.py/);
  assert.match(workflow.slice(hold, transfer), /exit 1/);
});

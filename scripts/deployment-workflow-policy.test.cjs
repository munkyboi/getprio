'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const workflow = yaml.load(fs.readFileSync(path.resolve(__dirname, '../.github/workflows/deploy-digitalocean.yml'), 'utf8'));

test('production deployment requires an explicit manual dispatch', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.permissions.contents, 'read');
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(workflow.jobs.deploy.environment.name, 'production');
});

test('checkout and release are bound to the requested revision', () => {
  const steps = workflow.jobs.deploy.steps;
  const checkout = steps.find((step) => step.uses === 'actions/checkout@v4');
  const validate = steps.findIndex((step) => step.id === 'release_request');
  const release = steps.findIndex((step) => step.id === 'deploy-production');
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.ok(validate >= 0 && validate < release);
  assert.equal(steps[release].env.RELEASE_TARGET, '${{ steps.release_request.outputs.target }}');
  assert.match(steps[release].run, /git rev-parse HEAD/);
  assert.match(steps[release].run, /git status --porcelain --untracked-files=no/);
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { selectDeploymentCommit, verifyCheckout } = require('../production-release-request.cjs');
const target = 'a'.repeat(40);
const environment = { GITHUB_REPOSITORY: 'munkyboi/getprio', GITHUB_SHA: target, GITHUB_EVENT_NAME: 'workflow_run', GITHUB_REF: 'refs/heads/main' };
const event = () => ({ repository: { full_name: 'munkyboi/getprio' }, workflow_run: { name: 'CI', conclusion: 'success', event: 'push', head_branch: 'main', head_sha: target, head_repository: { full_name: 'munkyboi/getprio', fork: false } } });

test('requires the checked out source to match the validated target', () => {
  const git = (head, status) => (_program, args) => args[0] === 'rev-parse' ? head + '\n' : status;
  verifyCheckout(target, git(target, ''));
  assert.throws(() => verifyCheckout(target, git('b'.repeat(40), '')), /rejected/);
  assert.throws(() => verifyCheckout(target, git(target, ' M tracked\n')), /rejected/);
});

test('only accepts successful same-repository main CI commit', () => {
  assert.equal(selectDeploymentCommit(environment, event()), target);
  for (const mutate of [
    (e) => { e.workflow_run.head_sha = 'b'.repeat(40); },
    (e) => { e.workflow_run.conclusion = 'failure'; },
    (e) => { e.workflow_run.event = 'pull_request'; },
    (e) => { e.workflow_run.head_repository.fork = true; },
    (e) => { e.workflow_run.head_branch = 'other'; },
    (e) => { e.workflow_run.name = 'not CI'; },
  ]) { const item = event(); mutate(item); assert.throws(() => selectDeploymentCommit(environment, item), /rejected/); }
});

test('dispatch requires main and repository identity', () => {
  const env = { ...environment, GITHUB_EVENT_NAME: 'workflow_dispatch' };
  const item = { repository: { full_name: 'munkyboi/getprio' }, ref: 'refs/heads/main' };
  assert.equal(selectDeploymentCommit(env, item), target);
  assert.throws(() => selectDeploymentCommit(env, { ...item, ref: 'refs/heads/other' }), /rejected/);
  assert.throws(() => selectDeploymentCommit({ ...env, GITHUB_REPOSITORY: 'other/repo' }, item), /rejected/);
});

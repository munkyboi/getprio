'use strict';

// Authenticates the deployment commit against the GitHub Actions event. This
// does not attest built artifacts or authorize host-side release on its own.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const REPOSITORY = 'munkyboi/getprio';
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function selectDeploymentCommit(environment, event) {
  if (!environment || !event || environment.GITHUB_REPOSITORY !== REPOSITORY ||
      event.repository?.full_name !== REPOSITORY || !sha(environment.GITHUB_SHA)) throw new Error('Deployment event rejected');
  if (environment.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    if (environment.GITHUB_REF !== 'refs/heads/main' || event.ref !== 'refs/heads/main') throw new Error('Deployment event rejected');
    return environment.GITHUB_SHA;
  }
  const run = event.workflow_run;
  if (environment.GITHUB_EVENT_NAME !== 'workflow_run' || !run || run.name !== 'CI' ||
      run.conclusion !== 'success' || run.event !== 'push' || run.head_branch !== 'main' ||
      run.head_repository?.full_name !== REPOSITORY || run.head_repository?.fork !== false ||
      !sha(run.head_sha) || run.head_sha !== environment.GITHUB_SHA) throw new Error('Deployment event rejected');
  return run.head_sha;
}

function main() {
  const filename = process.env.GITHUB_EVENT_PATH;
  if (!filename) throw new Error('Deployment event unavailable');
  const info = fs.statSync(filename);
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Deployment event unavailable');
  const event = JSON.parse(fs.readFileSync(filename, 'utf8'));
  // Canonicalize the validated hex value before writing the Actions output.
  const target = Buffer.from(selectDeploymentCommit(process.env, event), 'hex').toString('hex');
  verifyCheckout(target);
  if (!process.env.GITHUB_OUTPUT) throw new Error('Deployment output unavailable');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `target=${target}\n`);
}
function verifyCheckout(target, run = execFileSync) {
  if (!sha(target)) throw new Error('Deployment checkout rejected');
  const options = {
    encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1' },
  };
  const head = run('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], options).trim();
  const trackedChanges = run('/usr/bin/git', ['status', '--porcelain', '--untracked-files=no'], options);
  if (head !== target || trackedChanges !== '') throw new Error('Deployment checkout rejected');
}
if (require.main === module) {
  try { main(); } catch { console.error('Deployment event validation failed'); process.exitCode = 1; }
}
module.exports = { selectDeploymentCommit, verifyCheckout };

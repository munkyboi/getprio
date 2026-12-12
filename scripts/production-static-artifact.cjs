'use strict';
// CI-side digest only. A trusted transport and lock-held host verification are
// still required before any stage can be published.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { stagedInventory } = require('./production-static-transaction.cjs');
const { verifyCheckout } = require('./production-release-request.cjs');

function digestStage(stage, target) {
  if (typeof stage !== 'string' || !path.isAbsolute(stage) || !/^[a-f0-9]{40}$/.test(target || '')) throw new Error('Invalid static artifact');
  const resolved = fs.realpathSync(stage);
  if (resolved !== stage || fs.lstatSync(stage).isSymbolicLink()) throw new Error('Invalid static artifact');
  const inventory = stagedInventory({ stage });
  return crypto.createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
}
function requireSiteKey(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Turnstile site key unavailable');
}
function main() {
  if (process.argv.length === 3 && process.argv[2] === '--check-site-key') {
    requireSiteKey(process.env.TURNSTILE_SITE_KEY);
    return;
  }
  const [stage, target] = process.argv.slice(2);
  if (process.argv.length !== 4 || !process.env.GITHUB_OUTPUT) throw new Error('Invalid static artifact request');
  verifyCheckout(target);
  const digest = digestStage(stage, target);
  verifyCheckout(target);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\n`);
}
if (require.main === module) {
  try { main(); } catch { console.error('Static artifact validation failed'); process.exitCode = 1; }
}
module.exports = { digestStage, requireSiteKey };

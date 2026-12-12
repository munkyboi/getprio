'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '../../deploy/systemd');
const read = (name) => fs.readFileSync(path.join(dir, `getprio-sandbox-${name}.service`), 'utf8');

test('sandbox data services share a private network and use distinct sandbox paths', () => {
  const db = read('db'), api = read('api'), ingress = read('ingress');
  for (const unit of [db, api, ingress]) {
    assert.match(unit, /^PrivateNetwork=yes$/m);
    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
    assert.match(unit, /^TemporaryFileSystem=\/run:ro$/m);
  }
  for (const unit of [api, ingress]) assert.match(unit, /^JoinsNamespaceOf=getprio-sandbox-db\.service$/m);
  assert.match(db, /postgres -D \/var\/lib\/getprio-sandbox\/postgres -h 127\.0\.0\.1 -p 55432/);
  assert.match(api, /sandboxApiServer\.js/);
  assert.match(api, /pg_isready/);
  assert.match(api, /test -S \/run\/getprio-sandbox-control\/sandbox-key\.sock/);
  assert.match(ingress, /sandbox-unix-ingress\.cjs/);
  assert.match(ingress, /\/dev\/tcp\/127\.0\.0\.1\/5051/);
  for (const unit of [db, api, ingress]) assert.doesNotMatch(unit, /pm2|\bgetprio-api\b/);
});

test('key control uses a distinct account and private credential file', () => {
  const control = read('control'), api = read('api');
  assert.match(control, /^User=getprio-sandbox-control$/m);
  assert.match(control, /^EnvironmentFile=\/etc\/getprio\/sandbox-control\.env$/m);
  assert.match(control, /^RuntimeDirectoryMode=0710$/m);
  assert.match(api, /^User=getprio-sandbox$/m);
  assert.match(api, /^Group=getprio-sandbox-control$/m);
  assert.match(control, /^Group=getprio-sandbox-control$/m);
  assert.match(read('ingress'), /^User=getprio-sandbox-ingress$/m);
  assert.match(read('ingress'), /^Group=getprio-sandbox-web$/m);
  assert.doesNotMatch(api, /^EnvironmentFile=.*sandbox-control\.env$/m);
  assert.match(api, /^InaccessiblePaths=.*sandbox-control\.env/m);
});

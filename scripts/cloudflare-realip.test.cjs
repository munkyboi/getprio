const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const installer = path.resolve(__dirname, 'install-cloudflare-realip.py');
const configure = path.resolve(__dirname, 'configure-production-host-routing.sh');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'getprio-realip-'));
  const v4 = path.join(root, 'ips-v4');
  const v6 = path.join(root, 'ips-v6');
  const include = path.join(root, 'realip.conf');
  fs.writeFileSync(v4, Array.from({ length: 10 }, (_, index) => `11.${index}.0.0/16`).join('\n'));
  fs.writeFileSync(v6, Array.from({ length: 5 }, (_, index) => `2606:${index.toString(16)}::/32`).join('\n'));
  return { root, v4, v6, include };
}

function runPython(args) {
  return spawnSync('/usr/bin/python3', args, { encoding: 'utf8', shell: false });
}

function runConfigure(env) {
  // The child PATH supplies only the fake nginx/sudo commands used to force a
  // rollback; the launched Bash executable and script remain fixed paths.
  return spawnSync('/bin/bash', [configure], { encoding: 'utf8', shell: false, env: { ...process.env, ...env } });
}

test('official-source format creates a fresh IPv4 and IPv6 trust include', () => {
  const { v4, v6, include } = fixture();
  const args = [installer, '--output', include, '--source-v4', `file://${v4}`, '--source-v6', `file://${v6}`];
  assert.equal(runPython(args).status, 0);
  const content = fs.readFileSync(include, 'utf8');
  assert.equal((content.match(/^set_real_ip_from /gm) || []).length, 15);
  assert.match(content, /real_ip_header CF-Connecting-IP;/);
  assert.equal(runPython([installer, '--check', '--output', include]).status, 0);
  assert.equal(runPython(args).status, 0);
  assert.equal(fs.readFileSync(include, 'utf8'), content);
});

test('invalid or stale CIDR sources fail closed without replacing the previous include', () => {
  const { v4, v6, include } = fixture();
  const args = [installer, '--output', include, '--source-v4', `file://${v4}`, '--source-v6', `file://${v6}`];
  assert.equal(runPython(args).status, 0);
  const previous = fs.readFileSync(include, 'utf8');
  const old = new Date(Date.now() - 26 * 60 * 60 * 1000);
  fs.utimesSync(include, old, old);
  assert.notEqual(runPython([installer, '--check', '--output', include]).status, 0);
  fs.writeFileSync(v4, '0.0.0.0/0\n');
  assert.notEqual(runPython(args).status, 0);
  assert.equal(fs.readFileSync(include, 'utf8'), previous);
  assert.notEqual(runPython([installer, '--check', '--output', include]).status, 0);
  fs.writeFileSync(include, previous.replace('real_ip_recursive off;', 'allow all;\nreal_ip_recursive off;'));
  assert.notEqual(runPython([installer, '--check', '--output', include]).status, 0);
});

test('privileged installer refuses alternate output paths and symlink outputs', () => {
  const { root, include } = fixture();
  const pretendRoot = [
    '-c',
    'import os, runpy, sys; script, output = sys.argv[1:3]; os.geteuid = lambda: 0; sys.argv = [script, "--output", output]; runpy.run_path(script, run_name="__main__")',
    installer,
    include,
  ];
  const rootAttempt = runPython(pretendRoot);
  assert.notEqual(rootAttempt.status, 0);
  assert.match(rootAttempt.stderr, /privileged output must be the dedicated Nginx include/u);
  const link = path.join(root, 'link.conf');
  fs.symlinkSync(include, link);
  const linkAttempt = runPython([installer, '--check', '--output', link]);
  assert.notEqual(linkAttempt.status, 0);
  assert.match(linkAttempt.stderr, /output must not be a symlink/u);
});

test('configuration refuses an invalid CIDR update before changing a site', () => {
  const { root, v4, v6, include } = fixture();
  const site = path.join(root, 'getprio.conf');
  const original = 'server { server_name api.getprio.online sandbox-api.getprio.online; proxy_pass http://127.0.0.1:5000; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; }\n';
  fs.writeFileSync(site, original);
  fs.writeFileSync(v6, '::/0\n');
  const result = runConfigure({
    NGINX_SITE_FILE: site, NGINX_APP_ROOT: '/srv/getprio', NGINX_REQUIRE_ALL: '0',
    NGINX_SKIP_RELOAD: '1', NGINX_REALIP_INCLUDE_FILE: include,
    NGINX_REALIP_V4_SOURCE: `file://${v4}`, NGINX_REALIP_V6_SOURCE: `file://${v6}`,
  });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(site, 'utf8'), original);
  assert.equal(fs.existsSync(include), false);
});

test('failed Nginx validation restores both the site and previous trust list', () => {
  const { root, v4, v6, include } = fixture();
  const site = path.join(root, 'getprio.conf');
  const original = 'server { server_name api.getprio.online sandbox-api.getprio.online; proxy_pass http://127.0.0.1:5000; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; }\n';
  fs.writeFileSync(site, original);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  for (const [name, body] of Object.entries({
    sudo: '#!/bin/sh\n[ "$1" = "-n" ] && shift\n"$@"\n',
    nginx: '#!/bin/sh\nexit 1\n',
    systemctl: '#!/bin/sh\nexit 0\n',
  })) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  const result = runConfigure({
    PATH: `${bin}:${process.env.PATH}`, NGINX_SITE_FILE: site, NGINX_APP_ROOT: '/srv/getprio',
    NGINX_REQUIRE_ALL: '0', NGINX_REALIP_INCLUDE_FILE: include,
    NGINX_REALIP_V4_SOURCE: `file://${v4}`, NGINX_REALIP_V6_SOURCE: `file://${v6}`,
  });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(site, 'utf8'), original);
  assert.equal(fs.existsSync(include), false);
});

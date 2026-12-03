const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'getprio-document-security-'));
const helper = path.join(__dirname, 'nginx-document-security.py');
const site = path.join(dir, 'site.conf');
const apply = file => execFileSync('python3', [helper, 'apply', file]);
const verify = file => execFileSync('python3', [helper, 'verify', file]);
test('document headers and rollback are safe', () => {
try {
  const source = `server { listen 80; server_name app.getprio.online; add_header X-Existing "one" always; location / { try_files $uri /index.html; } location /assets { add_header Cache-Control "max-age=30" always; if ($request_method = GET) { add_header X-Inner "ok"; } } }\nserver { listen 443 ssl; server_name app.getprio.online; location / { add_header X-Other "value; brace { safe"; } }\nserver { server_name api.getprio.online; add_header X-API untouched; }\n`;
  fs.writeFileSync(site, source); apply(site); const first = fs.readFileSync(site, 'utf8'); verify(site); apply(site); assert.equal(fs.readFileSync(site, 'utf8'), first);
  assert.equal((first.match(/frame-ancestors 'none'/g) || []).length, 5); // two servers and three nested overrides
  assert.match(first, /add_header X-Existing "one" always;/); assert.match(first, /add_header Cache-Control "max-age=30" always;/); assert.match(first, /add_header X-Inner "ok";/); assert.match(first, /server_name api\.getprio\.online; add_header X-API untouched;/);
  fs.writeFileSync(site, first.replace('add_header Referrer-Policy "no-referrer" always;', 'add_header Referrer-Policy "origin" always;')); assert.throws(() => execFileSync('python3', [helper, 'verify', site], { stdio: 'pipe' }));
  for (const quotedName of ['"Referrer-Policy"', "'Referrer-Policy'"]) {
    fs.writeFileSync(site, `server { server_name app.getprio.online; add_header ${quotedName} "unsafe-url" always; }`);
    assert.throws(() => execFileSync('python3', [helper, 'apply', site], { stdio: 'pipe' }));
    assert.throws(() => execFileSync('python3', [helper, 'verify', site], { stdio: 'pipe' }));
  }
  const include = path.join(dir, 'headers.conf'); fs.writeFileSync(include, 'add_header X-External value;\n');
  fs.writeFileSync(site, `server { server_name app.getprio.online; location / { include ${include}; } }`); assert.throws(() => execFileSync('python3', [helper, 'apply', site], { stdio: 'pipe' }));
  fs.writeFileSync(include, 'ssl_protocols TLSv1.2 TLSv1.3;\n'); apply(site); verify(site);
  const outside = '/etc/passwd';
  const escaped = path.join(dir, 'escaped');
  fs.symlinkSync(outside, escaped);
  assert.throws(() => execFileSync('python3', [helper, 'apply', escaped], { stdio: 'pipe' }));
  fs.writeFileSync(site, `server { server_name app.getprio.online; include ${escaped}; }`);
  assert.throws(() => execFileSync('python3', [helper, 'apply', site], { stdio: 'pipe' }));
  assert.throws(() => execFileSync('python3', [helper, 'apply', `${dir}/../outside`], { stdio: 'pipe' }));
  const insideLink = path.join(dir, 'inside-link');
  fs.symlinkSync(include, insideLink);
  fs.writeFileSync(site, `server { server_name app.getprio.online; include ${insideLink}; }`);
  apply(site); verify(site);
  const expanded = path.join(dir, 'expanded'); fs.writeFileSync(expanded, 'events {} http { add_header X-Global hello; server { server_name app.getprio.online; } }');
  assert.throws(() => execFileSync('python3', [helper, 'guard-global', expanded], { stdio: 'pipe' }));
  fs.writeFileSync(expanded, 'events {} http { server { server_name app.getprio.online; add_header X-Local value; } }'); execFileSync('python3', [helper, 'guard-global', expanded]);
  const primary = path.join(dir, 'primary'); const developer = path.join(dir, 'developer'); const enabled = path.join(dir, 'enabled');
  fs.writeFileSync(primary, 'server { server_name app.getprio.online; root /old; }\nserver { server_name api.getprio.online; proxy_set_header Host $host; proxy_pass http://127.0.0.1:5000; }\n');
  fs.writeFileSync(developer, 'previous developer configuration\n'); fs.symlinkSync('previous-target', enabled);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'nginx'), '#!/bin/sh\nif [ "$1" = "-T" ]; then echo "events {} http {}"; exit 0; fi\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NGINX_SITE_FILE: primary, NGINX_DEVELOPER_SITE_FILE: developer, NGINX_DEVELOPER_ENABLED_FILE: enabled };
  const before = fs.readFileSync(primary, 'utf8');
  assert.throws(() => execFileSync('bash', [path.join(__dirname, 'configure-developer-hosts.sh')], { env, stdio: 'pipe' }));
  assert.equal(fs.readFileSync(primary, 'utf8'), before); assert.equal(fs.readFileSync(developer, 'utf8'), 'previous developer configuration\n'); assert.equal(fs.readlinkSync(enabled), 'previous-target');
  fs.writeFileSync(path.join(bin, 'nginx'), '#!/bin/sh\nif [ "$1" = "-T" ]; then echo "events {} http {}"; fi\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.throws(() => execFileSync('bash', [path.join(__dirname, 'configure-developer-hosts.sh')], { env, stdio: 'pipe' }));
  assert.equal(fs.readFileSync(primary, 'utf8'), before); assert.equal(fs.readFileSync(developer, 'utf8'), 'previous developer configuration\n'); assert.equal(fs.readlinkSync(enabled), 'previous-target');
  execFileSync('bash', [path.join(__dirname, 'configure-developer-hosts.sh')], { env: { ...env, NGINX_SKIP_RELOAD: '1' }, stdio: 'pipe' }); verify(developer);
  console.log('Nginx document security transform and rollback tests passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

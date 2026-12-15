const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "getprio-nginx-routing-"));
const site = path.join(root, "getprio");
const developer = path.join(root, "developer");
const realip = path.join(root, "realip.conf");
const v4 = path.join(root, "v4.txt");
const v6 = path.join(root, "v6.txt");
fs.writeFileSync(v4, Array.from({ length: 10 }, (_, index) => `11.${index}.0.0/16`).join("\n"));
fs.writeFileSync(v6, Array.from({ length: 5 }, (_, index) => `2606:${index.toString(16)}::/32`).join("\n"));
execFileSync("python3", [path.resolve(__dirname, "install-cloudflare-realip.py"), "--output", realip, "--source-v4", `file://${v4}`, "--source-v6", `file://${v6}`]);
fs.writeFileSync(site, `server { server_name getprio.online; root /var/www/getprio/frontend/dist; }\nserver { server_name app.getprio.online; root /var/www/getprio/frontend/dist-customer; }\nserver { server_name vendor.getprio.online; root /var/www/getprio/frontend/dist-vendor; }\nserver { server_name platform.getprio.online; root /var/www/getprio/platform-dashboard/dist; }\nserver { server_name api.getprio.online sandbox-api.getprio.online; include ${realip}; proxy_pass http://127.0.0.1:5000; proxy_set_header X-GetPrio-Ingress-Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header CF-Connecting-IP $remote_addr; proxy_set_header X-Forwarded-Host $host; proxy_set_header X-Forwarded-Proto $scheme; proxy_set_header X-Forwarded-Port $server_port; proxy_set_header Forwarded ""; }\n`);
fs.writeFileSync(developer, "server { server_name developers.getprio.online; root /var/www/getprio/developer-portal/dist; }\n");
const protect = (file) => execFileSync("python3", [path.resolve(__dirname, "nginx-document-security.py"), "apply", file]);
protect(site); protect(developer);
const script = path.resolve(__dirname, "verify-production-host-routing.sh");
const env = { ...process.env, NGINX_SITE_FILE: site, NGINX_DEVELOPER_SITE_FILE: developer, NGINX_REALIP_INCLUDE_FILE: realip, NGINX_APP_ROOT: "/var/www/getprio///" };
execFileSync(script, { env, stdio: "pipe" });
const validDeveloper = fs.readFileSync(developer, "utf8");
fs.writeFileSync(developer, validDeveloper.replace('add_header Referrer-Policy "no-referrer" always;', 'add_header Referrer-Policy "origin" always;'));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
fs.writeFileSync(developer, validDeveloper);
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-For $remote_addr;', 'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;'));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;', 'proxy_set_header X-Forwarded-For $remote_addr;'));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Host $host;', 'proxy_set_header X-Forwarded-Host $http_x_forwarded_host;'));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Host $http_x_forwarded_host;', 'proxy_set_header X-Forwarded-Host $host;'));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Proto $scheme;', 'proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;'));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;', 'proxy_set_header X-Forwarded-Proto $scheme;'));

if (process.env.NGINX_TEST_BINARY) {
  const originalSite = fs.readFileSync(site, "utf8");
  fs.writeFileSync(site, originalSite.replace('proxy_pass http://127.0.0.1:5000;', 'location / { proxy_pass http://127.0.0.1:5000; }'));
  const realEnabled = path.join(root, "real-enabled"), realBin = path.join(root, "real-bin");
  fs.mkdirSync(realEnabled); fs.mkdirSync(realBin); fs.mkdirSync(path.join(root, "logs"));
  fs.symlinkSync(site, path.join(realEnabled, "site.conf")); fs.symlinkSync(developer, path.join(realEnabled, "developer.conf"));
  const main = path.join(root, "nginx.conf");
  fs.writeFileSync(main, `pid ${root}/nginx.pid; error_log ${root}/error.log; events {} http { access_log off; include ${realEnabled}/*.conf; }\n`);
  fs.writeFileSync(path.join(realBin, "nginx"), '#!/bin/sh\nexec "$NGINX_TEST_BINARY" -T -p "$FIXTURE_NGINX_ROOT/" -c "$FIXTURE_NGINX_MAIN"\n', { mode: 0o755 });
  const realEnv = { ...env, PATH: `${realBin}:${process.env.PATH}`, NGINX_CONFIG_DIR: root, FIXTURE_NGINX_ROOT: root, FIXTURE_NGINX_MAIN: main };
  const unrelated = path.join(root, "unused.conf"); fs.writeFileSync(unrelated, 'server { server_name app.getprio.online; root /wrong; }\n');
  execFileSync(script, { env: realEnv, stdio: "pipe" });
  fs.symlinkSync(unrelated, path.join(realEnabled, "duplicate.conf"));
  assert.throws(() => execFileSync(script, { env: realEnv, stdio: "pipe" }));
  fs.unlinkSync(path.join(realEnabled, "duplicate.conf"));
  for (const host of ["api.getprio.online", "sandbox-api.getprio.online"]) {
    fs.writeFileSync(unrelated, `server { server_name ${host}; location / { proxy_pass http://127.0.0.1:9999; } }\n`);
    fs.symlinkSync(unrelated, path.join(realEnabled, "duplicate.conf"));
    assert.throws(() => execFileSync(script, { env: realEnv, stdio: "pipe" }));
    fs.unlinkSync(path.join(realEnabled, "duplicate.conf"));
  }
  const safeRealSite = fs.readFileSync(site, "utf8");
  fs.writeFileSync(site, safeRealSite.replace('location / { proxy_pass http://127.0.0.1:5000; }', 'location / { proxy_pass http://127.0.0.1:5000; } location /api/ { return 302 https://evil.invalid; }'));
  assert.throws(() => execFileSync(script, { env: realEnv, stdio: "pipe" }));
  fs.writeFileSync(site, originalSite);
}

const includes = path.join(root, "conf.d", "tls.conf");
fs.mkdirSync(path.dirname(includes), { recursive: true });
fs.writeFileSync(includes, "server { listen 443 ssl; server_name getprio.online; root /var/www/getprio/frontend/dist; }\n");
protect(includes);
const inactive = path.join(root, "sites-available", "disabled");
fs.mkdirSync(path.dirname(inactive));
fs.writeFileSync(inactive, "server { server_name app.getprio.online; root /wrong; }\n");
const bin = path.join(root, "bin"); fs.mkdirSync(bin);
const list = path.join(root, "active-list");
fs.writeFileSync(path.join(bin, "nginx"), '#!/bin/sh\n[ "$1" = "-T" ] || exit 1\nwhile IFS= read -r f; do printf "# configuration file %s:\n" "$f"; cat "$f" || exit 1; printf "\n"; done < "$NGINX_FIXTURE_LIST"\n', { mode: 0o755 });
const setActive = (...files) => fs.writeFileSync(list, files.join("\n") + "\n");
const activeEnv = { ...env, PATH: `${bin}:${process.env.PATH}`, NGINX_FIXTURE_LIST: list, NGINX_CONFIG_DIR: root };
setActive(site, developer, includes);
execFileSync(script, { env: activeEnv, stdio: "pipe" }); // Inactive invalid file is ignored.
setActive(site, developer, includes, inactive);
assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
setActive(site, developer, includes);
for (const host of ['api.getprio.online', 'sandbox-api.getprio.online']) {
  fs.writeFileSync(inactive, `server { server_name ${host}; location / { proxy_pass http://127.0.0.1:9999; } }\n`);
  setActive(site, developer, includes, inactive);
  assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
}
fs.writeFileSync(inactive, 'server { server_name api.getprio.online; location / { proxy_pass http://127.0.0.1:5000; proxy_set_header X-Real-IP $remote_addr; } }\n');
setActive(site, developer, includes, inactive);
assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
fs.writeFileSync(inactive, `server { server_name api.getprio.online; include ${realip}; location / { proxy_pass http://127.0.0.1:5000; } location /unrelated { proxy_set_header X-GetPrio-Ingress-Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header CF-Connecting-IP $remote_addr; proxy_set_header X-Forwarded-Host $host; proxy_set_header X-Forwarded-Proto $scheme; proxy_set_header X-Forwarded-Port $server_port; proxy_set_header Forwarded ""; } }\n`);
assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
const savedSite = fs.readFileSync(site, "utf8");
for (const extra of ['location /api/ { return 302 https://evil.invalid; }', 'location /private/ { root /tmp; }']) {
  fs.writeFileSync(site, savedSite.replace('proxy_pass http://127.0.0.1:5000;', `proxy_pass http://127.0.0.1:5000; ${extra}`));
  setActive(site, developer, includes);
  assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
}
fs.writeFileSync(site, savedSite);
setActive(site, developer, includes);
assert.throws(() => execFileSync(script, { env: { ...activeEnv, NGINX_REQUIRE_HTTPS: "1" }, stdio: "pipe" }));
fs.writeFileSync(includes, "server { listen 443 ssl; server_name getprio.online; root /wrong/frontend/dist; }\n"); protect(includes);
assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
fs.writeFileSync(includes, "server { listen 443 ssl; server_name getprio.online; root /var/www/getprio/frontend/dist; }\n"); protect(includes);
const split = path.join(root, "split.conf"); fs.writeFileSync(split, 'server_name "app.getprio.online";\n');
setActive(site, developer, includes, split);
assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
const outside = path.join(root, "outside.conf"); fs.symlinkSync("/etc/passwd", outside); setActive(site, developer, includes, outside);
assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));
setActive(site, developer, includes);
fs.appendFileSync(includes, `# configuration file ${site}:\n`);
assert.throws(() => execFileSync(script, { env: activeEnv, stdio: "pipe" }));

const customRoot = path.join(root, "custom-root");
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replaceAll("/var/www/getprio", customRoot));
fs.writeFileSync(developer, fs.readFileSync(developer, "utf8").replaceAll("/var/www/getprio", customRoot));
execFileSync(script, { env: { ...env, NGINX_APP_ROOT: customRoot }, stdio: "pipe" });

fs.writeFileSync(developer, "server_name developers.getprio.online; root /var/www/getprio/developer-portal/dist;\n");
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace("sandbox-api.getprio.online", "sandbox-api.example.invalid"));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
console.log("production host routing validation passed");

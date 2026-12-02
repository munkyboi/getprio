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
const script = path.resolve(__dirname, "verify-production-host-routing.sh");
const env = { ...process.env, NGINX_SITE_FILE: site, NGINX_DEVELOPER_SITE_FILE: developer, NGINX_REALIP_INCLUDE_FILE: realip, NGINX_APP_ROOT: "/var/www/getprio///" };
execFileSync(script, { env, stdio: "pipe" });
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-For $remote_addr;', 'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;'));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;', 'proxy_set_header X-Forwarded-For $remote_addr;'));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Host $host;', 'proxy_set_header X-Forwarded-Host $http_x_forwarded_host;'));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Host $http_x_forwarded_host;', 'proxy_set_header X-Forwarded-Host $host;'));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Proto $scheme;', 'proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;'));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace('proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;', 'proxy_set_header X-Forwarded-Proto $scheme;'));

const includes = path.join(root, "conf.d", "tls.conf");
fs.mkdirSync(path.dirname(includes), { recursive: true });
fs.writeFileSync(includes, "server { listen 443 ssl; server_name getprio.online; root /var/www/getprio/frontend/dist; }\n");
execFileSync(script, { env: { ...env, NGINX_CONFIG_DIR: root }, stdio: "pipe" });
assert.throws(() => execFileSync(script, { env: { ...env, NGINX_CONFIG_DIR: root, NGINX_REQUIRE_HTTPS: "1" }, stdio: "pipe" }));
fs.writeFileSync(includes, "server { listen 443 ssl; server_name getprio.online; root /wrong/frontend/dist; }\n");
assert.throws(() => execFileSync(script, { env: { ...env, NGINX_CONFIG_DIR: root }, stdio: "pipe" }));
fs.writeFileSync(includes, "server { listen 443 ssl; server_name getprio.online; root /var/www/getprio/frontend/dist; }\n");

const customRoot = path.join(root, "custom-root");
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replaceAll("/var/www/getprio", customRoot));
fs.writeFileSync(developer, fs.readFileSync(developer, "utf8").replaceAll("/var/www/getprio", customRoot));
execFileSync(script, { env: { ...env, NGINX_APP_ROOT: customRoot }, stdio: "pipe" });

fs.writeFileSync(developer, "server_name developers.getprio.online; root /var/www/getprio/developer-portal/dist;\n");
fs.writeFileSync(site, fs.readFileSync(site, "utf8").replace("sandbox-api.getprio.online", "sandbox-api.example.invalid"));
assert.throws(() => execFileSync(script, { env, stdio: "pipe" }));
console.log("production host routing validation passed");

#!/usr/bin/env bash

set -euo pipefail

site_file="${NGINX_SITE_FILE:-/etc/nginx/sites-available/getprio}"
realip_include="${NGINX_REALIP_INCLUDE_FILE:-/etc/nginx/snippets/getprio-cloudflare-realip.conf}"
app_root="${NGINX_APP_ROOT:-${DO_APP_DIR:-/var/www/getprio}}"
while [[ "$app_root" != "/" && "$app_root" == */ ]]; do
  app_root="${app_root%/}"
done
if [[ "$site_file" != /* || "$app_root" != /* || ! -f "$site_file" ]]; then
  echo "An existing absolute Nginx site file and application root are required." >&2
  exit 1
fi
if [[ ! "$realip_include" =~ ^/[A-Za-z0-9_./-]+$ ]]; then
  echo "A safe absolute Cloudflare CIDR include path is required." >&2
  exit 1
fi

if [[ "${NGINX_SKIP_RELOAD:-0}" == "1" ]]; then
  run_privileged() { "$@"; }
elif [[ "$(id -u)" -eq 0 ]]; then
  run_privileged() { "$@"; }
elif sudo -n true 2>/dev/null; then
  run_privileged() { sudo -n "$@"; }
else
  echo "Root or passwordless sudo is required to update Nginx routing." >&2
  exit 1
fi

tmp_file="$(mktemp)"
old_site="$(mktemp)"
old_realip="$(mktemp)"
had_realip=0
trap 'rm -f "$tmp_file" "$old_site" "$old_realip"' EXIT
cp -p "$site_file" "$old_site"
if [[ -f "$realip_include" ]]; then
  cp -p "$realip_include" "$old_realip"
  had_realip=1
fi
restore_realip() {
  if [[ "$had_realip" == "1" ]]; then
    run_privileged install -m 644 "$old_realip" "$realip_include"
  else
    run_privileged rm -f "$realip_include"
  fi
}

# The deployment workflow already calls this script before restarting the API.
# Prepare the trusted-peer list before installing a site that includes it.
if grep -Fq 'proxy_pass http://127.0.0.1:5000;' "$site_file"; then
  realip_args=(--output "$realip_include")
  if [[ -n "${NGINX_REALIP_V4_SOURCE:-}" || -n "${NGINX_REALIP_V6_SOURCE:-}" ]]; then
    if [[ -z "${NGINX_REALIP_V4_SOURCE:-}" || -z "${NGINX_REALIP_V6_SOURCE:-}" ]]; then
      echo "Both Cloudflare CIDR sources are required for an override." >&2
      exit 1
    fi
    realip_args+=(--source-v4 "$NGINX_REALIP_V4_SOURCE" --source-v6 "$NGINX_REALIP_V6_SOURCE")
  fi
  run_privileged python3 "$(dirname "$0")/install-cloudflare-realip.py" "${realip_args[@]}"
fi

python3 - "$site_file" "$app_root" "$tmp_file" "$realip_include" <<'PY'
import pathlib
import re
import sys
import os

source, root, target = map(pathlib.Path, sys.argv[1:4])
realip_include = sys.argv[4]
text = source.read_text()
mapping = {
    "getprio.online": f"{root}/frontend/dist",
    "app.getprio.online": f"{root}/frontend/dist-customer",
    "vendor.getprio.online": f"{root}/frontend/dist-vendor",
    "platform.getprio.online": f"{root}/platform-dashboard/dist",
}
server_start = re.compile(r"\bserver\s*\{")
changed = []
changed_https = []
ssl_template = None
out = []
cursor = 0
def secure_api_block(block):
    proxies = ("proxy_pass http://127.0.0.1:5000;", "proxy_pass http://unix:/run/getprio-sandbox/ingress.sock:;")
    selected = next((proxy for proxy in proxies if proxy in block), None)
    if not selected:
        return block
    names = re.search(r"\bserver_name\s+([^;]+);", block)
    if not names or not {"api.getprio.online", "sandbox-api.getprio.online"}.intersection(names.group(1).split()):
        return block
    block = re.sub(rf"\binclude\s+(?:{re.escape(realip_include)}|[^;]*getprio-cloudflare-realip\.conf);", "", block)
    block = re.sub(r"(\bserver_name\s+[^;]+;)", rf"\1\n  include {realip_include};", block, count=1)
    for header in ("X-GetPrio-Ingress-Host", "X-Real-IP", "X-Forwarded-For", "CF-Connecting-IP", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port", "Forwarded"):
        block = re.sub(rf"\bproxy_set_header\s+{header}\s+[^;]+;", "", block, flags=re.I)
    block = block.replace(selected, selected + "\n    proxy_set_header X-GetPrio-Ingress-Host $host;\n    proxy_set_header X-Real-IP $remote_addr;\n    proxy_set_header X-Forwarded-For $remote_addr;\n    proxy_set_header CF-Connecting-IP $remote_addr;\n    proxy_set_header X-Forwarded-Host $host;\n    proxy_set_header X-Forwarded-Proto $scheme;\n    proxy_set_header X-Forwarded-Port $server_port;\n    proxy_set_header Forwarded \"\";")
    return block

for match in server_start.finditer(text):
    if match.start() < cursor:
        continue
    depth = 0
    end = None
    for index in range(match.end() - 1, len(text)):
        if text[index] == "{":
            depth += 1
        elif text[index] == "}":
            depth -= 1
            if depth == 0:
                end = index + 1
                break
    if end is None:
        raise SystemExit("Unbalanced Nginx server block.")
    block = secure_api_block(text[match.start():end])
    if re.search(r"\blisten\s+(?:\[::\]:)?443(?:\s+ssl)?\s*;", block):
        ssl_template = ssl_template or block
    names = re.search(r"\bserver_name\s+([^;]+);", block)
    hosts = set(names.group(1).split()) if names else set()
    if {"api.getprio.online", "sandbox-api.getprio.online"} <= hosts and "proxy_pass http://127.0.0.1:5000;" in block:
        if block.count("proxy_pass http://127.0.0.1:5000;") != 1:
            raise SystemExit("Ambiguous API proxy block.")
        production = re.sub(r"(\bserver_name\s+)[^;]+;", rf"\1{' '.join(sorted(hosts - {'sandbox-api.getprio.online'}))};", block, count=1)
        sandbox = re.sub(r"(\bserver_name\s+)[^;]+;", r"\1sandbox-api.getprio.online;", block, count=1)
        sandbox = sandbox.replace("proxy_pass http://127.0.0.1:5000;", "proxy_pass http://unix:/run/getprio-sandbox/ingress.sock:;")
        out.append(text[cursor:match.start()]); out.append(production + "\n" + sandbox); cursor = end
        continue
    static_hosts = [host for host in mapping if host in hosts]
    if static_hosts:
        clones = []
        for host in static_hosts:
            clone = re.sub(r"(\bserver_name\s+)[^;]+;", rf"\1{host};", block, count=1)
            expected = mapping[host]
            clone, count = re.subn(r"(?m)^([ \t]*)root\s+[^;]+;", rf"\g<1>root {expected};", clone)
            if count == 0:
                clone = re.sub(r"(\bserver_name\s+[^;]+;)", rf"\1\n  root {expected};", clone, count=1)
            clones.append(clone)
            changed.append(host)
            if re.search(r"\blisten\s+(?:\[::\]:)?443(?:\s+ssl)?\s*;", clone):
                changed_https.append(host)
        non_static_hosts = sorted(hosts - set(static_hosts))
        if non_static_hosts:
            clones.append(re.sub(r"(\bserver_name\s+)[^;]+;", rf"\1{' '.join(non_static_hosts)};", block, count=1))
        out.append(text[cursor:match.start()])
        out.append("\n".join(clones))
        cursor = end
        continue
    out.append(text[cursor:match.start()])
    out.append(block)
    cursor = end
out.append(text[cursor:])
missing = sorted(set(mapping) - set(changed))
if missing and os.environ.get("NGINX_REQUIRE_ALL", "1") == "1":
    raise SystemExit("Missing production host server block(s): " + ", ".join(missing))
if missing and os.environ.get("NGINX_APPEND_MISSING", "1") == "1":
    out.append("\n")
    for host in missing:
        out.append(
            "server {\n"
            "  listen 80;\n"
            f"  server_name {host};\n"
            f"  root {mapping[host]};\n"
            "  index index.html;\n"
            "  location / { try_files $uri $uri/ /index.html; }\n"
            "}\n"
        )
if os.environ.get("NGINX_REQUIRE_HTTPS", "0") == "1":
    missing_https = sorted(set(mapping) - set(changed_https))
    if missing_https and ssl_template is None and not (os.environ.get("NGINX_SSL_CERT") and os.environ.get("NGINX_SSL_KEY")):
        raise SystemExit("Missing HTTPS server block template for: " + ", ".join(missing_https))
    for host in missing_https:
        certificate = re.findall(r"(?m)^\s*ssl_certificate(?:_key)?\s+[^;]+;", ssl_template or "")
        if not certificate:
            certificate = [f"ssl_certificate {os.environ['NGINX_SSL_CERT']};", f"ssl_certificate_key {os.environ['NGINX_SSL_KEY']};"]
        out.append(
            "\nserver {\n"
            "  listen 443 ssl;\n"
            f"  server_name {host};\n"
            f"  root {mapping[host]};\n"
            "  index index.html;\n"
            "  location / { try_files $uri $uri/ /index.html; }\n"
            + "".join(f"  {line.strip()}\n" for line in certificate)
            + "}\n"
        )
pathlib.Path(target).write_text("".join(out))
PY

if ! run_privileged install -m 644 "$tmp_file" "$site_file"; then
  restore_realip
  exit 1
fi
if [[ "${NGINX_SKIP_RELOAD:-0}" != "1" ]]; then
  if ! run_privileged nginx -t; then
    run_privileged install -m 644 "$old_site" "$site_file"
    restore_realip
    echo "Nginx validation failed; previous site restored without reload." >&2
    exit 1
  fi
  if ! run_privileged systemctl reload nginx; then
    run_privileged install -m 644 "$old_site" "$site_file"
    restore_realip
    run_privileged nginx -t && run_privileged systemctl reload nginx || true
    echo "Nginx reload failed; previous site and CIDR include restored." >&2
    exit 1
  fi
fi
echo "Production static host roots configured in $site_file."

#!/usr/bin/env bash

set -euo pipefail

site_file="${NGINX_SITE_FILE:-/etc/nginx/sites-available/getprio}"
realip_include="${NGINX_REALIP_INCLUDE_FILE:-/etc/nginx/snippets/getprio-cloudflare-realip.conf}"
developer_site_file="${NGINX_DEVELOPER_SITE_FILE:-/etc/nginx/sites-available/getprio-developer-portal}"
config_dir="${NGINX_CONFIG_DIR:-}"
app_root="${NGINX_APP_ROOT:-${DO_APP_DIR:-/var/www/getprio}}"
while [[ "$app_root" != "/" && "$app_root" == */ ]]; do
  app_root="${app_root%/}"
done

if [[ "$app_root" != /* ]]; then
  echo "An absolute Nginx application root is required." >&2
  exit 1
fi

for required in "$site_file" "$developer_site_file"; do
  if [[ ! -f "$required" ]]; then
    echo "Required Nginx configuration is missing: $required" >&2
    exit 1
  fi
done

# Validate every active literal browser server, including duplicate virtual hosts.
# Inspect module loaders separately: system module symlinks may resolve outside
# /etc/nginx, and directory names alone do not prove an include's context.
python3 "$(dirname "$0")/nginx-document-security.py" verify "$site_file"
python3 "$(dirname "$0")/nginx-document-security.py" verify "$developer_site_file"
if [[ -n "$config_dir" && -d "$config_dir" ]]; then
  if [[ -L "${config_dir%/}/modules-enabled" ]]; then
    echo "The Nginx module configuration directory must not be a symlink." >&2
    exit 1
  fi
  if [[ -d "${config_dir%/}/modules-enabled" ]]; then
    if ! module_files="$(find "${config_dir%/}/modules-enabled" \( -type f -o -type l \) -print)"; then
      echo "Cannot inspect Nginx module configuration." >&2
      exit 1
    fi
    while IFS= read -r config_file; do
      [[ -n "$config_file" ]] || continue
      python3 "$(dirname "$0")/nginx-document-security.py" verify-module "$config_file"
    done <<< "$module_files"
  fi
  if ! config_files="$(find "$config_dir" -path "${config_dir%/}/modules-enabled" -prune -o \( -type f -o -type l \) -print)"; then
    echo "Cannot inspect Nginx configuration." >&2
    exit 1
  fi
  while IFS= read -r config_file; do
    [[ -n "$config_file" ]] || continue
    python3 "$(dirname "$0")/nginx-document-security.py" verify "$config_file"
  done <<< "$config_files"
fi

site_contents="$(cat "$site_file")"
developer_contents="$(cat "$developer_site_file")"
all_contents="$site_contents\n$developer_contents"

if [[ -n "$config_dir" && -d "$config_dir" ]]; then
  while IFS= read -r config_file; do
    all_contents+="\n$(cat "$config_file")"
  done < <(find "$config_dir" \( -type f -o -type l \) -print)
fi

require_host() {
  local host="$1"
  if ! grep -Eq "server_name[^;]*${host}([[:space:];]|$)" <<<"$all_contents"; then
    echo "Missing Nginx server_name for ${host}." >&2
    exit 1
  fi
}

require_root() {
  local host="$1" root="$2" contents="$3"; local https="${4:-0}"
  if python3 - "$host" "$root" "$https" "$site_file" "$developer_site_file" "$config_dir" <<'PY'
import pathlib
import re
import sys

host, expected_root, require_https, *files = sys.argv[1:]
require_https = require_https == "1"
paths = []
for item in files:
    if not item:
        continue
    path = pathlib.Path(item)
    paths.extend(path.rglob("*") if path.is_dir() else [path])
found = False
found_https = False
mismatches = []
for path in paths:
    if not path.is_file():
        continue
    text = path.read_text(errors="replace")
    for match in re.finditer(r"\bserver\s*\{", text):
        depth = 0
        end = None
        for index in range(match.end() - 1, len(text)):
            depth += text[index] == "{"
            depth -= text[index] == "}"
            if depth == 0:
                end = index + 1
                break
        block = text[match.start():end] if end else ""
        names = re.search(r"\bserver_name\s+([^;]+);", block)
        if names and host in names.group(1).split():
            found = True
            if re.search(r"\blisten\s+(?:\[::\]:)?443(?:\s+ssl)?\s*;", block):
                found_https = True
            if not re.search(rf"\broot\s+{re.escape(expected_root)};", block):
                roots = re.findall(r"\broot\s+([^;]+);", block)
                mismatches.append((str(path), roots))
if mismatches:
    print(f"{host}: active blocks have roots {mismatches}; expected {expected_root}", file=sys.stderr)
    raise SystemExit(1)
raise SystemExit(0 if found and (not require_https or found_https) else 1)
PY
  then :; else
    echo "Host ${host} is not mapped to the expected root ${root}." >&2
    exit 1
  fi
}

require_root getprio.online "${app_root}/frontend/dist" "$site_contents" "${NGINX_REQUIRE_HTTPS:-0}"
require_root app.getprio.online "${app_root}/frontend/dist-customer" "$site_contents" "${NGINX_REQUIRE_HTTPS:-0}"
require_root vendor.getprio.online "${app_root}/frontend/dist-vendor" "$site_contents" "${NGINX_REQUIRE_HTTPS:-0}"
require_root platform.getprio.online "${app_root}/platform-dashboard/dist" "$site_contents" "${NGINX_REQUIRE_HTTPS:-0}"
require_root developers.getprio.online "${app_root}/developer-portal/dist" "$developer_contents" "${NGINX_REQUIRE_HTTPS:-0}"
require_host api.getprio.online
require_host sandbox-api.getprio.online

if ! grep -Fq 'proxy_pass http://127.0.0.1:5000;' <<<"$site_contents" \
  || ! grep -Fq 'proxy_set_header X-GetPrio-Ingress-Host $host;' <<<"$site_contents"; then
  echo "API ingress proxy or sandbox isolation header is missing." >&2
  exit 1
fi

python3 "$(dirname "$0")/install-cloudflare-realip.py" --check --output "$realip_include"
python3 - "$site_file" "$developer_site_file" "$config_dir" "$realip_include" <<'PY'
import pathlib
import re
import sys

site, developer, config_dir, include = sys.argv[1:]
paths = [pathlib.Path(site), pathlib.Path(developer)]
if config_dir and pathlib.Path(config_dir).is_dir():
    paths.extend(path for path in pathlib.Path(config_dir).rglob("*") if path.is_file())
checked = 0
for path in set(paths):
    text = path.read_text(errors="replace")
    for match in re.finditer(r"\bserver\s*\{", text):
        depth = 0
        end = None
        for index in range(match.end() - 1, len(text)):
            depth += text[index] == "{"
            depth -= text[index] == "}"
            if depth == 0:
                end = index + 1
                break
        block = text[match.start():end] if end else ""
        names = re.search(r"\bserver_name\s+([^;]+);", block)
        if not names or not {"api.getprio.online", "sandbox-api.getprio.online"}.intersection(names.group(1).split()):
            continue
        if "proxy_pass http://127.0.0.1:5000;" not in block:
            continue
        checked += 1
        required = [
            f"include {include};",
            "proxy_set_header X-Real-IP $remote_addr;",
            "proxy_set_header X-Forwarded-For $remote_addr;",
            "proxy_set_header CF-Connecting-IP $remote_addr;",
            "proxy_set_header X-Forwarded-Host $host;",
            "proxy_set_header X-Forwarded-Proto $scheme;",
            "proxy_set_header X-Forwarded-Port $server_port;",
            'proxy_set_header Forwarded "";',
        ]
        if any(block.count(item) != 1 for item in required) or "$proxy_add_x_forwarded_for" in block:
            raise SystemExit("API ingress does not have the required sanitized client IP routing")
if checked == 0:
    raise SystemExit("No API ingress proxy was verified")
PY

echo "Production host routing verified: marketing, customer, vendor, platform, developers, API and sandbox API."

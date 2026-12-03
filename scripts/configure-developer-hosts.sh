#!/usr/bin/env bash

set -euo pipefail

nginx_site_file="${NGINX_SITE_FILE:-/etc/nginx/sites-available/getprio}"
developer_site_file="${NGINX_DEVELOPER_SITE_FILE:-/etc/nginx/sites-available/getprio-developer-portal}"
developer_enabled_file="${NGINX_DEVELOPER_ENABLED_FILE:-/etc/nginx/sites-enabled/getprio-developer-portal}"
developer_root="${DEVELOPER_PORTAL_ROOT:-/var/www/getprio/developer-portal/dist}"
developer_ssl_certificate="${DEVELOPER_PORTAL_SSL_CERT:-}"
developer_ssl_certificate_key="${DEVELOPER_PORTAL_SSL_KEY:-}"

case "$developer_root" in
  /*) ;;
  *)
    echo "DEVELOPER_PORTAL_ROOT must be an absolute path: $developer_root" >&2
    exit 1
    ;;
esac

if [[ "$developer_root" == *$'\n'* || "$developer_root" == *$'\r'* ]]; then
  echo "DEVELOPER_PORTAL_ROOT cannot contain a newline." >&2
  exit 1
fi

if [ ! -f "$nginx_site_file" ]; then
  echo "Nginx site file not found: $nginx_site_file" >&2
  exit 1
fi

if [[ "${NGINX_SKIP_RELOAD:-0}" == "1" ]]; then
  run_privileged() { "$@"; }
elif [ "$(id -u)" -eq 0 ]; then
  run_privileged() { "$@"; }
elif sudo -n true 2>/dev/null; then
  run_privileged() { sudo -n "$@"; }
else
  echo "Root or passwordless sudo is required to update Nginx." >&2
  exit 1
fi

if ! grep -Eq 'server_name[[:space:]]+(app\.)?getprio\.online([[:space:];]|$)' "$nginx_site_file"; then
  echo "Expected app.getprio.online or getprio.online Nginx server block was not found." >&2
  exit 1
fi

if ! grep -Eq 'server_name[[:space:]]+api\.getprio\.online([[:space:];]|$)' "$nginx_site_file"; then
  echo "Expected api.getprio.online Nginx server block was not found." >&2
  exit 1
fi

if [[ -z "$developer_ssl_certificate" ]]; then
  developer_ssl_certificate="$(awk '$1 == "ssl_certificate" { sub(/;$/, "", $2); print $2; exit }' "$nginx_site_file")"
fi
if [[ -z "$developer_ssl_certificate_key" ]]; then
  developer_ssl_certificate_key="$(awk '$1 == "ssl_certificate_key" { sub(/;$/, "", $2); print $2; exit }' "$nginx_site_file")"
fi
has_developer_ssl=false
if [[ -n "$developer_ssl_certificate" && -n "$developer_ssl_certificate_key" && -f "$developer_ssl_certificate" && -f "$developer_ssl_certificate_key" ]]; then
  has_developer_ssl=true
elif grep -Eq 'listen[[:space:]]+(\[::\]:)?443([[:space:]]|;)' "$nginx_site_file"; then
  echo "An HTTPS Nginx listener exists, but no usable certificate was found for the developer portal." >&2
  echo "Set DEVELOPER_PORTAL_SSL_CERT and DEVELOPER_PORTAL_SSL_KEY or configure the certificate in $nginx_site_file." >&2
  exit 1
fi

# Stage both files first and retain snapshots until validation/reload succeeds.
site_tmp="$(mktemp)"
developer_site_tmp="$(mktemp)"
old_site="$(mktemp)"
old_developer="$(mktemp)"
expanded_config="$(mktemp)"
cp -p "$nginx_site_file" "$site_tmp"
cp -p "$nginx_site_file" "$old_site"
had_developer=0
if [[ -f "$developer_site_file" ]]; then cp -p "$developer_site_file" "$old_developer"; had_developer=1; fi
had_enabled=0
old_enabled=""
if [[ -L "$developer_enabled_file" ]]; then had_enabled=1; old_enabled="$(readlink "$developer_enabled_file")";
elif [[ -e "$developer_enabled_file" ]]; then echo "Developer enabled path must be a symlink." >&2; exit 1; fi
cleanup() { rm -f "$site_tmp" "$developer_site_tmp" "$old_site" "$old_developer" "$expanded_config"; }
trap cleanup EXIT
if [[ "${NGINX_SKIP_RELOAD:-0}" != 1 ]]; then
  if ! run_privileged nginx -T > "$expanded_config" 2>/dev/null ||
     ! python3 "$(dirname "$0")/nginx-document-security.py" guard-global "$expanded_config"; then
    echo "Cannot safely preserve global Nginx headers; routing was not changed." >&2
    exit 1
  fi
fi
python3 - "$site_tmp" <<'PYCODE'
import pathlib, re, sys
path = pathlib.Path(sys.argv[1])
text = path.read_text()
lines = []
for line in text.splitlines(keepends=True):
    if re.search(r'server_name\s+[^;]*developers\.getprio\.online', line):
        line = re.sub(r'\s+developers\.getprio\.online', '', line)
    if re.search(r'server_name\s+api\.getprio\.online', line) and 'sandbox-api.getprio.online' not in line:
        line = line.replace(';', ' sandbox-api.getprio.online;', 1)
    lines.append(line)
text = ''.join(lines)
if not re.search(r'proxy_set_header\s+X-GetPrio-Ingress-Host\s+\$host;', text):
    text = re.sub(r'(proxy_set_header\s+Host\s+\$host;)', r'\1\n    proxy_set_header X-GetPrio-Ingress-Host $host;', text)
path.write_text(text)
PYCODE

cat > "$developer_site_tmp" <<NGINX
server {
  listen 80;
  listen [::]:80;
  server_name developers.getprio.online;

  root $developer_root;
  index index.html;

  location / {
    try_files \$uri \$uri/ /index.html;
  }
}
NGINX

if [[ "$has_developer_ssl" == true ]]; then
  cat >> "$developer_site_tmp" <<NGINX

server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name developers.getprio.online;

  root $developer_root;
  index index.html;
  ssl_certificate $developer_ssl_certificate;
  ssl_certificate_key $developer_ssl_certificate_key;
NGINX
  if [[ -f /etc/letsencrypt/options-ssl-nginx.conf ]]; then
    printf '  include /etc/letsencrypt/options-ssl-nginx.conf;\n' >> "$developer_site_tmp"
  fi
  cat >> "$developer_site_tmp" <<'NGINX'

  location / {
    try_files $uri $uri/ /index.html;
  }
}
NGINX
fi

python3 "$(dirname "$0")/nginx-document-security.py" apply "$developer_site_tmp"

restore() {
  run_privileged install -m 644 "$old_site" "$nginx_site_file"
  if [[ "$had_developer" == 1 ]]; then
    run_privileged install -m 644 "$old_developer" "$developer_site_file"
  else
    run_privileged rm -f "$developer_site_file"
  fi
  if [[ "$had_enabled" == 1 ]]; then
    run_privileged ln -sfn "$old_enabled" "$developer_enabled_file"
  else
    run_privileged rm -f "$developer_enabled_file"
  fi
}
run_privileged mkdir -p "$(dirname "$developer_site_file")" "$(dirname "$developer_enabled_file")"
if ! run_privileged install -m 644 "$site_tmp" "$nginx_site_file" ||
   ! run_privileged install -m 644 "$developer_site_tmp" "$developer_site_file" ||
   ! run_privileged ln -sfn "$developer_site_file" "$developer_enabled_file"; then
  restore; exit 1
fi
if [[ "${NGINX_SKIP_RELOAD:-0}" != 1 ]]; then
  if ! run_privileged nginx -t; then
    restore; echo "Nginx validation failed; previous developer routing restored." >&2; exit 1
  fi
  if ! run_privileged systemctl reload nginx; then
    restore; run_privileged nginx -t && run_privileged systemctl reload nginx || true
    echo "Nginx reload failed; previous developer routing restored." >&2; exit 1
  fi
fi

echo "Nginx developer hosts are configured: developers.getprio.online (standalone portal) and sandbox-api.getprio.online (API alias)"

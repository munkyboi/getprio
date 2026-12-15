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

# When a configuration directory is supplied, inspect the exact files nginx -T
# says are active. The helper validates record contents and rejects ambiguity.
verification_files=("$site_file" "$developer_site_file")
if [[ -n "$config_dir" ]]; then
  if [[ ! -d "$config_dir" ]]; then echo "Nginx configuration directory is unavailable." >&2; exit 1; fi
  active_list="$(mktemp)"
  active_after="$(mktemp)"
  trap 'rm -f "$active_list" "$active_after"' EXIT
  if ! python3 "$(dirname "$0")/nginx-document-security.py" active-files / --require-active "$site_file" --require-active "$developer_site_file" > "$active_list"; then
    echo "Cannot safely inspect active Nginx configuration." >&2; exit 1
  fi
  verification_files=()
  while IFS=$'\t' read -r digest config_file; do
    [[ "$digest" =~ ^[0-9a-f]{64}$ && -n "$config_file" ]] || { echo "Invalid active Nginx record." >&2; exit 1; }
    verification_files+=("$config_file")
  done < "$active_list"
  [[ ${#verification_files[@]} -gt 0 ]] || { echo "No active Nginx configuration." >&2; exit 1; }
fi
for config_file in "${verification_files[@]}"; do
  python3 "$(dirname "$0")/nginx-document-security.py" verify "$config_file"
done

python3 "$(dirname "$0")/install-cloudflare-realip.py" --check --output "$realip_include"
python3 - "$(dirname "$0")/nginx-document-security.py" "$app_root" "$realip_include" "${NGINX_REQUIRE_HTTPS:-0}" "${verification_files[@]}" <<'PYCODE'
import importlib.util
import pathlib
import sys

helper_path, app_root, realip, require_https, *files = sys.argv[1:]
spec = importlib.util.spec_from_file_location('nginx_document_security', helper_path)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

def descend(nodes):
    for node in nodes:
        yield node
        yield from descend(node['children'])

def names(server):
    result = []
    for directive in server['directives']:
        if directive[0] != 'server_name': continue
        for name in directive[1:]:
            if name.startswith(('"', "'")): name = name[1:-1]
            name = name.lower()
            if any(char in name for char in ('\\', '~', '$')): raise ValueError('unsupported server name')
            if '*' in name:
                if any(helper.fnmatch.fnmatchcase(host, name) for host in helper.HOSTS | {'api.getprio.online', 'sandbox-api.getprio.online'}): raise ValueError('unsupported target wildcard')
                continue
            if name.startswith('.') and any(host == name[1:] or host.endswith(name) for host in helper.HOSTS | {'api.getprio.online', 'sandbox-api.getprio.online'}): raise ValueError('unsupported target wildcard')
            result.append(name)
    return result

servers = []
for filename in files:
    nodes, directives = helper.parse(pathlib.Path(filename).read_text())
    helper.assert_server_names_scoped(nodes, directives)
    servers.extend((node, names(node)) for node in descend(nodes) if node['words'] == ['server'])
expected = {
  'getprio.online': 'frontend/dist', 'app.getprio.online': 'frontend/dist-customer',
  'vendor.getprio.online': 'frontend/dist-vendor', 'platform.getprio.online': 'platform-dashboard/dist',
  'developers.getprio.online': 'developer-portal/dist',
}
for host, suffix in expected.items():
    matches = [server for server, hostnames in servers if host in hostnames]
    if not matches: raise ValueError('required browser host absent')
    for server in matches:
        roots = [d[1].strip('"\'') for d in server['directives'] if d[0] == 'root' and len(d) == 2]
        if roots != [str(pathlib.Path(app_root) / suffix)]: raise ValueError('browser host root mismatch')
    if require_https == '1' and not any(any(d[0] == 'listen' and len(d) > 1 and d[1].rsplit(':', 1)[-1] == '443' for d in server['directives']) for server in matches):
        raise ValueError('browser HTTPS listener absent')
api_hosts = {'api.getprio.online', 'sandbox-api.getprio.online'}
if not api_hosts.issubset({name for _, hostnames in servers for name in hostnames}): raise ValueError('required API host absent')
required_headers = {
  'x-real-ip': '$remote_addr', 'x-forwarded-for': '$remote_addr', 'cf-connecting-ip': '$remote_addr',
  'x-forwarded-host': '$host', 'x-forwarded-proto': '$scheme', 'x-forwarded-port': '$server_port',
  'forwarded': '', 'x-getprio-ingress-host': '$host',
}
def paths(node, parents=()):
    chain = (*parents, node)
    yield chain
    for child in node['children']:
        yield from paths(child, chain)

checked_hosts = set()
for server, hostnames in servers:
    selected = api_hosts.intersection(hostnames)
    if not selected: continue
    chains = list(paths(server))
    if any(d[0] in ('fastcgi_pass', 'uwsgi_pass', 'grpc_pass', 'scgi_pass', 'memcached_pass') for chain in chains for d in chain[-1]['directives']):
        raise ValueError('unsupported API upstream')
    proxied = [(chain, d) for chain in chains for d in chain[-1]['directives'] if d[0] == 'proxy_pass']
    if not proxied:
        redirects = [d for d in server['directives'] if d[0] == 'return']
        if server['children'] or len(redirects) != 1 or redirects[0] not in (["return", "301", "https://$host$request_uri"], ["return", "308", "https://$host$request_uri"]):
            raise ValueError('unverified API server')
        continue
    for chain in chains:
        context = chain[-1]
        if any(d[0] in ('return', 'rewrite', 'error_page', 'try_files', 'root', 'alias') for d in context['directives']):
            raise ValueError('unsupported API path handler')
        if context['words'][0] == 'location' and not any(d[0] == 'proxy_pass' for nested in descend([context]) for d in nested['directives']):
            raise ValueError('unverified API location')
    for chain, proxy in proxied:
        if proxy != ['proxy_pass', 'http://127.0.0.1:5000']:
            raise ValueError('unexpected API upstream')
        if sum(d == ['include', realip] for context in chain for d in context['directives']) != 1:
            raise ValueError('API real IP include is ambiguous')
        if any(d[0] in ('set_real_ip_from', 'real_ip_header', 'real_ip_recursive') for context in chain for d in context['directives']):
            raise ValueError('API real IP settings are overridden')
        inherited = next(([d for d in context['directives'] if d[0] == 'proxy_set_header'] for context in reversed(chain) if any(d[0] == 'proxy_set_header' for d in context['directives'])), [])
        for name, value in required_headers.items():
            values = [d[2].strip('"\'') for d in inherited if len(d) == 3 and d[1].strip('"\'').lower() == name]
            if values != [value]: raise ValueError('API ingress header missing or conflicting')
    checked_hosts.update(selected)
if checked_hosts != api_hosts: raise ValueError('API ingress proxy absent')
PYCODE

if [[ -n "$config_dir" ]]; then
  if ! python3 "$(dirname "$0")/nginx-document-security.py" active-files / --require-active "$site_file" --require-active "$developer_site_file" > "$active_after" || ! cmp -s "$active_list" "$active_after"; then
    echo "Active Nginx configuration changed during verification." >&2; exit 1
  fi
fi

echo "Production host routing verified: marketing, customer, vendor, platform, developers, API and sandbox API."

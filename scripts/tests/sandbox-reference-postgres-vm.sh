#!/usr/bin/env bash
set -euo pipefail
# Exclusive disposable no-share guest only; source is an already verified synthetic copy.
source_dir=${1:?synthetic source tree}
[[ $(id -u) == 0 && -x /usr/lib/postgresql/18/bin/initdb && -d "$source_dir/database/migrations" ]] || exit 2
[[ $(id -u nobody) == 65534 && $(id -g nobody) == 65534 && $(id -Gn nobody) == nogroup ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n'); unit="gps-reference-runtime-$id"
[[ $(systemctl show "$unit.service" -p LoadState --value) != loaded ]] || exit 2
dir=$(mktemp -d /var/tmp/getprio-reference-runtime.XXXXXXXX); chmod 755 "$dir"
mkdir "$dir/base"; chown nobody:nogroup "$dir/base"; chmod 700 "$dir/base"
owned=''
cleanup() {
  if [[ -n "$owned" ]]; then
    current=$(systemctl show "$unit.service" -p InvocationID --value 2>/dev/null || true)
    if [[ "$current" == "$owned" ]]; then systemctl stop "$unit.service"; else echo 'Identity changed; retain unit.' >&2; fi
  else echo 'No invocation recorded; inspect own unit before retry.' >&2; fi
  printf 'Retained synthetic runtime fixture: %s\n' "$dir"
}
trap cleanup EXIT
# Copy only the two adapted modules into this fresh synthetic source tree.
python3 - "$source_dir" "$dir/base" <<'PY'
import pathlib,sys
root=pathlib.Path(sys.argv[1]); base=sys.argv[2]
p=root/'scripts/sandbox-reference-postgres.cjs'; s=p.read_text()
for old,new in [("const BASE='/var/lib/getprio-reference';",f"const BASE='{base}';"),("const PG='/usr/lib/postgresql/16/bin/';","const PG='/usr/lib/postgresql/18/bin/';"),("createRequire('/opt/getprio/package.json')","createRequire('/usr/share/nodejs/pg/package.json')"),("/opt/getprio/node_modules/pg/lib/index.js","/usr/share/nodejs/pg/lib/index.js")]:
    if s.count(old)!=1: raise SystemExit('unexpected adaptation')
    s=s.replace(old,new)
p.write_text(s)
p=root/'scripts/sandbox-reference-pg-identity.cjs';s=p.read_text(); old='/usr/lib/postgresql/16/bin/postgres';new='/usr/lib/postgresql/18/bin/postgres'
if s.count(old)!=1: raise SystemExit('unexpected identity adaptation')
p.write_text(s.replace(old,new))
PY
systemd-run --quiet --unit="$unit" --property=PrivateNetwork=yes --property=NoNewPrivileges=yes --property=RemainAfterExit=yes \
  /usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs \
  /usr/bin/node "$source_dir/scripts/tests/sandbox-reference-postgres-vm.cjs" "$source_dir" "$dir/base"
owned=$(systemctl show "$unit.service" -p InvocationID --value); [[ "$owned" =~ ^[a-f0-9]{32}$ ]]
for _ in $(seq 1 1200); do
  [[ -f "$dir/base/result" ]] && break
  systemctl is-active --quiet "$unit.service" || exit 1
  sleep 0.1
done
[[ $(cat "$dir/base/result") == PASS && -f "$dir/base/pending" ]]
echo 'Synthetic reference startup and builder PASS; pending retained.'

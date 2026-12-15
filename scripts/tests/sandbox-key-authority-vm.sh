#!/usr/bin/env bash
set -euo pipefail
# Disposable guest only; synthetic PG with unique transient unit and data.
input=${1:?input directory}; pg=/usr/lib/postgresql/18/bin
[[ $(id -u) == 0 && -f "$input/sandboxAuthorityBaseline.js" && -f "$input/sandboxBaseline.js" && -f "$input/fixture.cjs" && -x "$pg/initdb" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n'); unit="gps-key-authority-$id"
[[ $(systemctl show "$unit.service" -p LoadState --value) != loaded ]] || exit 2
dir=$(mktemp -d /var/tmp/getprio-key-authority.XXXXXXXX); chmod 755 "$dir"; owned=''
cleanup() {
  if [[ -n "$owned" ]]; then
    current=$(systemctl show "$unit.service" -p InvocationID --value 2>/dev/null || true)
    if [[ "$current" == "$owned" ]]; then systemctl stop "$unit.service"; else echo 'Service identity changed; retained.' >&2; fi
  else echo 'No invocation recorded; inspect owned unit before retry.' >&2; fi
  printf 'Retained synthetic fixture: %s\n' "$dir"
}
trap cleanup EXIT
mkdir "$dir/pgdata"; chown postgres:postgres "$dir/pgdata"
runuser -u postgres -- "$pg/initdb" -D "$dir/pgdata" --auth-local=trust --auth-host=trust --no-instructions >/dev/null
systemd-run --quiet --unit="$unit" --property=PrivateNetwork=yes --property=User=postgres --property=Group=postgres \
  "$pg/postgres" -D "$dir/pgdata" -h 127.0.0.1 -p 55432 -k "$dir/pgdata"
owned=$(systemctl show "$unit.service" -p InvocationID --value); [[ "$owned" =~ ^[a-f0-9]{32}$ ]]
pid=$(systemctl show "$unit.service" -p MainPID --value); [[ "$pid" =~ ^[1-9][0-9]*$ ]]
for _ in $(seq 1 100); do
  nsenter -t "$pid" -n "$pg/pg_isready" -h 127.0.0.1 -p 55432 -t 1 >/dev/null 2>&1 && break
  systemctl is-active --quiet "$unit.service" || exit 1
  sleep 0.1
done
nsenter -t "$pid" -n node "$input/fixture.cjs" "$input"

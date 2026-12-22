#!/usr/bin/env bash
set -euo pipefail
# Disposable VM only: synthetic clusters, accounts and credentials.
source_dir=${1:?synthetic source tree}; runner=${2:?fixture python}
pg=/usr/lib/postgresql/18/bin
[[ $(id -u) == 0 && -d "$source_dir/scripts" && -f "$runner" && -x "$pg/initdb" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n'); sandbox="gps-e2e-$id-sandbox"; prod="gps-e2e-$id-prod"
for unit in "$sandbox" "$prod"; do [[ $(systemctl show "$unit.service" -p LoadState --value) != loaded ]] || exit 2; done
dir=$(mktemp -d /run/getprio-fresh-renew-e2e.XXXXXXXX); chmod 755 "$dir"
token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n'); [[ "$token" =~ ^[a-f0-9]{32}$ ]]
printf '%s' "$token" > "$dir/fresh-fixture-sentinel"; chmod 600 "$dir/fresh-fixture-sentinel"
sandbox_id=''; prod_id=''
cleanup_unit() {
  local unit=$1 expected=$2 actual
  if [[ -z "$expected" ]]; then
    [[ $(systemctl show "$unit.service" -p LoadState --value 2>/dev/null || true) != loaded ]] || return 1
    return 0
  fi
  actual=$(systemctl show "$unit.service" -p InvocationID --value 2>/dev/null || true)
  [[ "$actual" == "$expected" ]] || return 1
  systemctl stop "$unit.service" || return 1
  [[ $(systemctl show "$unit.service" -p MainPID --value 2>/dev/null) == 0 ]] || return 1
}
cleanup() {
  local failed=0
  cleanup_unit "$sandbox" "$sandbox_id" || failed=1
  cleanup_unit "$prod" "$prod_id" || failed=1
  printf 'Retained synthetic fixture: %s\n' "$dir"
  if [[ "$failed" != 0 ]]; then echo 'UNCERTAIN: owned fixture cleanup requires inspection' >&2; return 1; fi
}
trap cleanup EXIT
mkdir "$dir/sandbox" "$dir/prod"; chown postgres:postgres "$dir/sandbox" "$dir/prod"
printf '%s\n' 'synthetic-fixture-password-123456789' > "$dir/pw"; chmod 600 "$dir/pw"; chown postgres:postgres "$dir/pw"
for data in sandbox prod; do runuser -u postgres -- "$pg/initdb" -D "$dir/$data" --auth-local=trust --auth-host=scram-sha-256 --pwfile="$dir/pw" --no-instructions >/dev/null; done
port=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')
systemd-run --quiet --unit="$sandbox" --property=PrivateNetwork=yes --property=User=postgres --property=Group=postgres \
  "$pg/postgres" -D "$dir/sandbox" -h 127.0.0.1 -p 55432 -k "$dir/sandbox"
sandbox_id=$(systemctl show "$sandbox.service" -p InvocationID --value); [[ "$sandbox_id" =~ ^[a-f0-9]{32}$ ]]
sandbox_pid=$(systemctl show "$sandbox.service" -p MainPID --value); [[ "$sandbox_pid" =~ ^[1-9][0-9]*$ ]]
systemd-run --quiet --unit="$prod" --property=User=postgres --property=Group=postgres \
  "$pg/postgres" -D "$dir/prod" -h 127.0.0.1 -p "$port" -k "$dir/prod"
prod_id=$(systemctl show "$prod.service" -p InvocationID --value); [[ "$prod_id" =~ ^[a-f0-9]{32}$ ]]
for _ in $(seq 1 100); do
  if nsenter -t "$sandbox_pid" -n "$pg/pg_isready" -h 127.0.0.1 -p 55432 -t 1 >/dev/null 2>&1 && "$pg/pg_isready" -h 127.0.0.1 -p "$port" -t 1 >/dev/null 2>&1; then break; fi
  systemctl is-active --quiet "$sandbox.service" && systemctl is-active --quiet "$prod.service" || exit 1
  sleep 0.1
done
FRESH_FIXTURE_TOKEN="$token" python3 -I "$runner" "$source_dir" "$dir" "$sandbox.service" "$sandbox_pid" "$port" "$prod.service"

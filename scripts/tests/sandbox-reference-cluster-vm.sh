#!/usr/bin/env bash
set -euo pipefail
# Disposable VM only: third, separate synthetic PG cluster; no host credentials.
source_dir=${1:?synthetic source tree}; pg=/usr/lib/postgresql/18/bin
[[ $(id -u) == 0 && -d "$source_dir/scripts" && -x "$pg/initdb" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n'); unit="gps-reference-$id"
[[ $(systemctl show "$unit.service" -p LoadState --value) != loaded ]] || exit 2
dir=$(mktemp -d /var/tmp/getprio-reference-cluster.XXXXXXXX); chmod 755 "$dir"; owned=''
cleanup() {
  if [[ -n "$owned" ]]; then
    current=$(systemctl show "$unit.service" -p InvocationID --value 2>/dev/null || true)
    if [[ "$current" == "$owned" ]]; then systemctl stop "$unit.service"; else echo 'Reference identity changed; retained.' >&2; fi
  else echo 'No reference invocation recorded; inspect owned unit before retry.' >&2; fi
  printf 'Retained synthetic reference cluster: %s\n' "$dir"
}
trap cleanup EXIT
mkdir "$dir/data"; chown postgres:postgres "$dir/data"
runuser -u postgres -- "$pg/initdb" -D "$dir/data" --auth-local=trust --auth-host=trust --no-instructions >/dev/null
systemd-run --quiet --unit="$unit" --property=PrivateNetwork=yes --property=User=postgres --property=Group=postgres \
  "$pg/postgres" -D "$dir/data" -h 127.0.0.1 -p 55433 -k "$dir/data"
owned=$(systemctl show "$unit.service" -p InvocationID --value); [[ "$owned" =~ ^[a-f0-9]{32}$ ]]
pid=$(systemctl show "$unit.service" -p MainPID --value); [[ "$pid" =~ ^[1-9][0-9]*$ ]]
for _ in $(seq 1 100); do
  nsenter -t "$pid" -n "$pg/pg_isready" -h 127.0.0.1 -p 55433 -t 1 >/dev/null 2>&1 && break
  systemctl is-active --quiet "$unit.service" || exit 1
  sleep 0.1
done
export SYNTHETIC_REFERENCE_PID="$pid"
bash "$source_dir/scripts/tests/sandbox-supervised-provision-vm.sh" "$source_dir" "$source_dir/scripts/tests/sandbox-reference-cluster-vm.py"

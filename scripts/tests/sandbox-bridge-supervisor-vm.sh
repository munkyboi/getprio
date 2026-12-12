#!/usr/bin/env bash
set -euo pipefail
# Disposable VM only: synthetic transient service and fresh owned fixture.
supervisor=${1:?supervisor module}; fixture=${2:?fixture module}
[[ $(id -u) == 0 && -f "$supervisor" && -f "$fixture" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n'); unit="gps-supervisor-$id"
[[ $(systemctl show "$unit.service" -p LoadState --value) != loaded ]] || exit 2
dir=$(mktemp -d /tmp/getprio-bridge-supervisor.XXXXXXXX); chmod 700 "$dir"
owned=''
cleanup() {
  if [[ -n "$owned" ]]; then
    current=$(systemctl show "$unit.service" -p InvocationID --value 2>/dev/null || true)
    if [[ "$current" == "$owned" ]]; then systemctl stop "$unit.service"; else echo 'Service identity changed; retained.' >&2; fi
  fi
  printf 'Retained synthetic fixture: %s\n' "$dir"
}
trap cleanup EXIT
systemd-run --quiet --unit="$unit" --property=PrivateNetwork=yes /usr/bin/sleep 120
owned=$(systemctl show "$unit.service" -p InvocationID --value)
[[ "$owned" =~ ^[a-f0-9]{32}$ ]]
pid=$(systemctl show "$unit.service" -p MainPID --value)
[[ "$pid" =~ ^[1-9][0-9]*$ && "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/1/ns/net)" ]]
python3 "$fixture" "$supervisor" "$dir" "$pid"

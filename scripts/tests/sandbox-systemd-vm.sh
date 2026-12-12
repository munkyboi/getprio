#!/usr/bin/env bash
set -euo pipefail

# Disposable Linux VM only. Uses synthetic services and unique transient units.
proxy=${1:?expected absolute proxy fixture path}
pg_bin=${2:?expected PostgreSQL binary directory}
[[ "$proxy" == /* && -f "$proxy" && "$(id -u)" == 0 ]] || exit 2
[[ "$pg_bin" == /usr/lib/postgresql/*/bin && -x "$pg_bin/initdb" && -x "$pg_bin/postgres" && -x "$pg_bin/psql" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
prefix="gps-fixture-$id"
anchor="$prefix-anchor"; control="$prefix-control"; api="$prefix-api"; ingress="$prefix-ingress"
rundir="/run/$prefix-socket"; controldir="/run/$prefix-control"; dbdir="/run/$prefix-db"; probe="/run/$prefix-blocked.sock"
dir=$(mktemp -d /tmp/getprio-systemd-fixture.XXXXXXXX)
chmod 755 "$dir"
pid=''
probe_identity=''
anchor_id=''; control_id=''; api_id=''; ingress_id=''
stop_owned() {
  local unit=$1 expected=$2 current
  [[ -n "$expected" ]] || return 0
  current=$(systemctl show "$unit.service" -p InvocationID --value 2>/dev/null || true)
  [[ "$current" == "$expected" ]] || { echo "Unit identity changed; retained: $unit" >&2; return 1; }
  systemctl stop "$unit.service"
}
cleanup() {
  stop_owned "$ingress" "$ingress_id" || true
  stop_owned "$api" "$api_id" || true
  stop_owned "$control" "$control_id" || true
  stop_owned "$anchor" "$anchor_id" || true
  if [[ -n "$pid" && "$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')" == "$$" ]]; then
    kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
  fi
  if [[ -n "$probe_identity" && -S "$probe" && "$(stat -Lc '%d:%i' "$probe")" == "$probe_identity" ]]; then rm -f -- "$probe"; fi
  printf 'Retained synthetic fixture: %s\n' "$dir"
}
trap cleanup EXIT
for unit in "$anchor" "$control" "$api" "$ingress"; do
  if systemctl show "$unit.service" -p LoadState --value | grep -qx loaded; then exit 2; fi
done
[[ ! -e "$probe" && ! -e "$rundir" && ! -e "$controldir" && ! -e "$dbdir" ]]
mkdir "$dir/pgdata"; chown postgres:postgres "$dir/pgdata"
runuser -u postgres -- "$pg_bin/initdb" -D "$dir/pgdata" --auth=trust --no-instructions >/dev/null
node -e 'require("node:net").createServer(s=>s.end("host-socket")).listen(process.argv[1])' "$probe" &
pid=$!
for _ in $(seq 1 50); do [[ -S "$probe" ]] && break; kill -0 "$pid"; sleep 0.1; done
[[ -S "$probe" ]]
probe_identity=$(stat -Lc '%d:%i' "$probe")
cp -- "$proxy" "$dir/proxy.cjs"
chmod 644 "$dir/proxy.cjs"
cat > "$dir/api.cjs" <<'NODE'
const net = require('node:net');
const http = require('node:http');
const probe = net.connect(process.argv[2]);
probe.once('connect', () => process.exit(1));
probe.once('error', (error) => {
  if (error.code !== 'ENOENT') process.exit(1);
  const control = net.connect(process.argv[3]);
  control.once('error', () => process.exit(1));
  control.once('data', (data) => {
    if (data.toString() !== 'control-ok') process.exit(1);
    control.end();
    http.createServer((req, res) => res.end('isolated-api')).listen(5051, '127.0.0.1');
  });
});
NODE
cat > "$dir/control.cjs" <<'NODE'
const fs = require('node:fs');
const net = require('node:net');
net.createServer((socket) => socket.end('control-ok')).listen(process.argv[2], () => fs.chmodSync(process.argv[2], 0o660));
NODE
cat > "$dir/ingress.cjs" <<'NODE'
const { createIngress } = require(process.argv[2]);
process.umask(0o007);
createIngress({ socketPath: process.argv[3] }).listen().catch(() => { process.exitCode = 1; });
NODE
systemd-run --quiet --unit="$anchor" --property=PrivateNetwork=yes --property=User=postgres --property=Group=postgres \
  --property=ProtectSystem=strict --property="ReadWritePaths=$dir/pgdata" --property=TemporaryFileSystem=/run:ro \
  --property="RuntimeDirectory=$prefix-db" --property=RuntimeDirectoryMode=0700 --property="BindPaths=$dbdir" \
  "$pg_bin/postgres" -D "$dir/pgdata" -h 127.0.0.1 -p 55432 -k "$dbdir" -c unix_socket_permissions=0700
anchor_id=$(systemctl show "$anchor.service" -p InvocationID --value)
[[ "$anchor_id" =~ ^[a-f0-9]{32}$ ]]
anchor_pid=$(systemctl show "$anchor.service" -p MainPID --value)
[[ "$anchor_pid" =~ ^[1-9][0-9]*$ ]]
for _ in $(seq 1 100); do
  if nsenter -t "$anchor_pid" -n "$pg_bin/pg_isready" -h 127.0.0.1 -p 55432 -t 1 >/dev/null 2>&1; then break; fi
  systemctl is-active --quiet "$anchor.service" || exit 1
  sleep 0.1
done
nsenter -t "$anchor_pid" -n runuser -u postgres -- "$pg_bin/psql" -h 127.0.0.1 -p 55432 -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE ROLE sandbox_fixture LOGIN' -c 'CREATE DATABASE sandbox_fixture OWNER sandbox_fixture' >/dev/null
db_result=$(nsenter -t "$anchor_pid" -n runuser -u postgres -- "$pg_bin/psql" -h 127.0.0.1 -p 55432 -U sandbox_fixture -d sandbox_fixture -Atc 'SELECT current_database()')
[[ "$db_result" == sandbox_fixture ]]
systemd-run --quiet --unit="$control" --property=User=systemd-network --property=Group=nogroup \
  --property="RuntimeDirectory=$prefix-control" --property=RuntimeDirectoryMode=0710 \
  --property=TemporaryFileSystem=/run:ro --property="BindPaths=$controldir" \
  /usr/bin/node "$dir/control.cjs" "$controldir/sandbox-key.sock"
control_id=$(systemctl show "$control.service" -p InvocationID --value)
[[ "$control_id" =~ ^[a-f0-9]{32}$ ]]
for _ in $(seq 1 100); do
  if [[ -S "$controldir/sandbox-key.sock" && "$(stat -c '%a' "$controldir/sandbox-key.sock")" == 660 ]]; then break; fi
  systemctl is-active --quiet "$control.service" || exit 1
  sleep 0.1
done
[[ -S "$controldir/sandbox-key.sock" ]]
systemd-run --quiet --unit="$api" --property=PrivateNetwork=yes --property="JoinsNamespaceOf=$anchor.service" \
  --property=User=nobody --property=Group=nogroup --property=PrivateTmp=yes --property=TemporaryFileSystem=/run:ro \
  --property="BindReadOnlyPaths=$controldir" /usr/bin/node "$dir/api.cjs" "$probe" "$controldir/sandbox-key.sock"
api_id=$(systemctl show "$api.service" -p InvocationID --value)
[[ "$api_id" =~ ^[a-f0-9]{32}$ ]]
systemd-run --quiet --unit="$ingress" --property=PrivateNetwork=yes --property="JoinsNamespaceOf=$anchor.service" \
  --property=User=daemon --property=Group=www-data --property=PrivateTmp=yes --property="RuntimeDirectory=$prefix-socket" \
  --property=RuntimeDirectoryMode=0750 --property=TemporaryFileSystem=/run:ro --property="BindPaths=$rundir" \
  /usr/bin/node "$dir/ingress.cjs" "$dir/proxy.cjs" "$rundir/ingress.sock"
ingress_id=$(systemctl show "$ingress.service" -p InvocationID --value)
[[ "$ingress_id" =~ ^[a-f0-9]{32}$ ]]
for _ in $(seq 1 100); do
  if [[ -S "$rundir/ingress.sock" ]]; then break; fi
  systemctl is-active --quiet "$ingress.service" || exit 1
  sleep 0.1
done
[[ -S "$rundir/ingress.sock" ]]
api_pid=$(systemctl show "$api.service" -p MainPID --value)
anchor_pid=$(systemctl show "$anchor.service" -p MainPID --value)
[[ "$api_pid" =~ ^[1-9][0-9]*$ && "$anchor_pid" =~ ^[1-9][0-9]*$ ]]
[[ "$(readlink "/proc/$api_pid/ns/net")" == "$(readlink "/proc/$anchor_pid/ns/net")" ]]
[[ "$(readlink "/proc/$api_pid/ns/net")" != "$(readlink /proc/1/ns/net)" ]]
[[ "$(nsenter -t "$anchor_pid" -n /usr/sbin/ip -o link show | wc -l | tr -d ' ')" == 1 ]]
[[ -z "$(nsenter -t "$anchor_pid" -n /usr/sbin/ip -4 route show)" ]]
[[ -z "$(nsenter -t "$anchor_pid" -n /usr/sbin/ip -6 route show)" ]]
[[ "$(stat -c '%U:%G:%a' "$rundir")" == daemon:www-data:750 ]]
[[ "$(stat -c '%U:%G:%a' "$rundir/ingress.sock")" == daemon:www-data:770 ]]
result=$(runuser -u www-data -- curl --silent --show-error --retry 10 --retry-connrefused --retry-delay 1 --max-time 2 --unix-socket "$rundir/ingress.sock" http://localhost/)
[[ "$result" == isolated-api ]]
if runuser -u nobody -- curl --silent --max-time 2 --unix-socket "$rundir/ingress.sock" http://localhost/ >/dev/null 2>&1; then exit 1; fi
runuser -u www-data -- node -e 'const s=require("node:net").connect(process.argv[1]); s.on("connect",()=>process.exit(1)); s.on("error",e=>process.exit(e.code==="EACCES"?0:1));' "$controldir/sandbox-key.sock"
printf '%s\n' 'PASS: transient services share private network, host socket hidden, Unix ingress reachable.'

#!/usr/bin/env bash
set -euo pipefail
# Disposable VM only; no host data, retained services, or external credentials.
bridge=${1:?bridge module}; ingress=${2:?ingress module}; client=${3:?client module}; pg=/usr/lib/postgresql/18/bin
[[ $(id -u) == 0 && -f "$bridge" && -f "$ingress" && -f "$client" && -x "$pg/initdb" ]] || exit 2
id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
unit="gps-provision-$id"
[[ $(systemctl show "$unit.service" -p LoadState --value) != loaded ]] || exit 2
dir=$(mktemp -d /tmp/getprio-provision-bridge.XXXXXXXX)
chmod 755 "$dir"
owned=''; child=''
cleanup() {
  if [[ -n "$child" && "$(ps -o ppid= -p "$child" 2>/dev/null | tr -d ' ')" == "$$" ]]; then
    kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true
  fi
  if [[ -n "$owned" ]]; then
    current=$(systemctl show "$unit.service" -p InvocationID --value 2>/dev/null || true)
    if [[ "$current" == "$owned" ]]; then systemctl stop "$unit.service"; else echo 'Service identity changed; retained.' >&2; fi
  fi
  printf 'Retained synthetic fixture: %s\n' "$dir"
}
trap cleanup EXIT
mkdir "$dir/pgdata" "$dir/socket"; chmod 700 "$dir/socket"; chown postgres:postgres "$dir/pgdata"
runuser -u postgres -- "$pg/initdb" -D "$dir/pgdata" --auth=trust --no-instructions >/dev/null
cp "$bridge" "$dir/bridge.cjs"; cp "$ingress" "$dir/sandbox-unix-ingress.cjs"; cp "$client" "$dir/client.cjs"
systemd-run --quiet --unit="$unit" --property=PrivateNetwork=yes --property=User=postgres --property=Group=postgres \
  "$pg/postgres" -D "$dir/pgdata" -h 127.0.0.1 -p 55432 -k "$dir/pgdata"
owned=$(systemctl show "$unit.service" -p InvocationID --value)
[[ "$owned" =~ ^[a-f0-9]{32}$ ]]
pid=$(systemctl show "$unit.service" -p MainPID --value)
[[ "$pid" =~ ^[1-9][0-9]*$ ]]
for _ in $(seq 1 100); do
  nsenter -t "$pid" -n "$pg/pg_isready" -h 127.0.0.1 -p 55432 -t 1 >/dev/null 2>&1 && break
  systemctl is-active --quiet "$unit.service" || exit 1
  sleep 0.1
done
cat > "$dir/server.cjs" <<'NODE'
const net = require('node:net');
const { serviceSnapshot, verifyBoundary } = require(process.argv[2]);
const { createIngress } = require(process.argv[3]);
const fs = require('node:fs');
const db = serviceSnapshot(process.argv[4]);
verifyBoundary({uid: process.getuid(), directory: fs.lstatSync(process.argv[5]),
  selfNamespace: fs.readlinkSync('/proc/self/ns/net'), initNamespace: fs.readlinkSync('/proc/1/ns/net'), dbNamespace: db.namespace});
process.umask(0o077);
createIngress({socketPath: `${process.argv[5]}/.s.PGSQL.55432`, connect: () => {
  if (JSON.stringify(serviceSnapshot(process.argv[4])) !== JSON.stringify(db)) throw Error('service changed');
  return net.connect(55432, '127.0.0.1');
}}).listen().catch(() => { process.exitCode = 1; });
NODE
nsenter -t "$pid" -n node "$dir/server.cjs" "$dir/bridge.cjs" "$dir/sandbox-unix-ingress.cjs" "$unit.service" "$dir/socket" &
child=$!
for _ in $(seq 1 100); do [[ -S "$dir/socket/.s.PGSQL.55432" ]] && break; kill -0 "$child"; sleep 0.1; done
[[ -S "$dir/socket/.s.PGSQL.55432" && $(stat -c %a "$dir/socket/.s.PGSQL.55432") == 700 ]]
[[ $("$pg/psql" -h "$dir/socket" -p 55432 -U postgres -d postgres -Atc 'SELECT current_database()') == postgres ]]
unshare --mount --propagation private /bin/sh -c '
  set -eu
  mount -t tmpfs -o mode=755 tmpfs /run
  mkdir /run/getprio-sandbox-provision
  mount --bind "$1" /run/getprio-sandbox-provision
  node -e '\''const {Client}=require("pg"),{createSandboxProvisionClient}=require(process.argv[1]);
    const c=createSandboxProvisionClient({Client,connectionString:"postgres://postgres:syntheticpassword@127.0.0.1:55432/postgres"});
    (async()=>{await c.connect();const r=await c.query("SELECT current_database() AS name");await c.end();if(r.rows[0].name!=="postgres")process.exit(1)})().catch(()=>process.exit(1));'\'' "$2"
' sh "$dir/socket" "$dir/client.cjs"
echo 'PASS: isolated PG reached by fixed-path client through root-only Unix bridge.'

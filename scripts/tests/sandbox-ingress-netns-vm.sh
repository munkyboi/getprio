#!/usr/bin/env bash
set -euo pipefail

# Disposable VM only. The supplied proxy must be a copied, reviewed fixture.
proxy=${1:?expected absolute proxy fixture path}
[[ "$proxy" == /* && -f "$proxy" ]] || exit 2
dir=$(mktemp -d /tmp/getprio-ingress-test.XXXXXXXX)
pid=''
cleanup() {
  if [[ -f "$dir/child.pid" ]]; then
    child=$(cat "$dir/child.pid")
    if [[ "$child" =~ ^[0-9]+$ && -n "$pid" ]] && [[ "$(ps -o ppid= -p "$child" | tr -d ' ')" == "$pid" ]]; then
      kill "$child" 2>/dev/null || true
    fi
  fi
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf -- "$dir"
}
trap cleanup EXIT
export TEST_INGRESS_PROXY="$proxy" TEST_INGRESS_SOCKET="$dir/ingress.sock" TEST_INGRESS_PID="$dir/child.pid"
unshare --net --fork --kill-child bash -c '
  set -euo pipefail
  /usr/sbin/ip link set lo up
  [[ "$(/usr/sbin/ip -o link show | wc -l | tr -d " ")" == 1 ]]
  [[ -z "$(/usr/sbin/ip route show)" ]]
  echo "$$" > "$TEST_INGRESS_PID"
  exec node -e '\''
    const http = require("node:http");
    const { createIngress } = require(process.env.TEST_INGRESS_PROXY);
    const target = http.createServer((req, res) => { res.end("sandbox-private"); });
    target.listen(5051, "127.0.0.1", async () => {
      try { await createIngress({ socketPath: process.env.TEST_INGRESS_SOCKET }).listen(); }
      catch { process.exit(1); }
    });
  '\''
' &
pid=$!
for _ in $(seq 1 100); do
  if [[ -S "$TEST_INGRESS_SOCKET" ]]; then break; fi
  kill -0 "$pid" 2>/dev/null || { wait "$pid"; exit 1; }
  sleep 0.1
done
[[ -S "$TEST_INGRESS_SOCKET" ]]
result=$(curl --silent --show-error --max-time 5 --unix-socket "$TEST_INGRESS_SOCKET" http://localhost/)
[[ "$result" == 'sandbox-private' ]]
printf '%s\n' 'PASS: host-side Unix client reached private-network loopback service.'

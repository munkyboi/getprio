#!/bin/bash
set -euo pipefail
umask 077
test "$(id -u)" -ne 0
initdb=/usr/lib/postgresql/18/bin/initdb
pg_ctl=/usr/lib/postgresql/18/bin/pg_ctl
node=/usr/bin/node
test -x "$initdb" && test -x "$pg_ctl" && test -x "$node"
test -n "${NODE_PATH:-}" && test -f "$NODE_PATH/pg/package.json"
root=$(mktemp -d "${TMPDIR:-/tmp}/getprio-fresh-pg.XXXXXXXX")
root=$(cd "$root" && pwd -P)
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
cleanup() {
  local failed=0
  for data in "$root/prod-data" "$root/sand-data"; do
    if [ -f "$data/fresh-test-sentinel" ] && [ "$(cat "$data/fresh-test-sentinel")" = "$token" ]; then
      if [ -f "$data/postmaster.pid" ]; then
        local pid start expected_pid expected_start
        pid=$(head -n 1 "$data/postmaster.pid")
        if [ ! -f "$data/fresh-test-process" ]; then failed=1; continue; fi
        read -r expected_pid expected_start < "$data/fresh-test-process"
        if ! [[ "$pid" =~ ^[1-9][0-9]*$ ]] || [ "$pid" != "$expected_pid" ] ||
            [ "$(stat -c %u "/proc/$pid" 2>/dev/null || true)" != "$(id -u)" ] ||
            [ "$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null || true)" != "$expected_start" ] ||
            ! tr '\0' '\n' < "/proc/$pid/cmdline" | grep -Fx -- "$data" >/dev/null; then
          failed=1; continue
        fi
        if ! "$pg_ctl" -D "$data" -m fast -w stop >/dev/null 2>&1; then failed=1; fi
        if kill -0 "$pid" 2>/dev/null; then failed=1; fi
      fi
    fi
  done
  if [ -S "$root/prod-sock/.s.PGSQL.56401" ] || [ -S "$root/sand-sock/.s.PGSQL.56402" ]; then failed=1; fi
  # Retain the owned fixture for inspection; never remove pre-existing data.
  if [ "$failed" -ne 0 ]; then printf 'UNCERTAIN: fixture process cleanup incomplete\n' >&2; return 1; fi
}
record_process() {
  local data=$1 pid start
  pid=$(head -n 1 "$data/postmaster.pid")
  [[ "$pid" =~ ^[1-9][0-9]*$ ]]
  test "$(stat -c %u "/proc/$pid")" = "$(id -u)"
  start=$(awk '{print $22}' "/proc/$pid/stat")
  [[ "$start" =~ ^[1-9][0-9]*$ ]]
  tr '\0' '\n' < "/proc/$pid/cmdline" | grep -Fx -- "$data" >/dev/null
  printf '%s %s\n' "$pid" "$start" > "$data/fresh-test-process"
}
token=$(openssl rand -hex 16)
trap cleanup EXIT INT TERM
mkdir -m 700 "$root/prod-sock" "$root/sand-sock"
"$initdb" -D "$root/prod-data" -A trust -U "$(id -un)" --no-sync >/dev/null
"$initdb" -D "$root/sand-data" -A trust -U "$(id -un)" --no-sync >/dev/null
printf '%s' "$token" > "$root/prod-data/fresh-test-sentinel"
printf '%s' "$token" > "$root/sand-data/fresh-test-sentinel"
"$pg_ctl" -D "$root/prod-data" -l "$root/prod.log" -o "-c listen_addresses='' -c unix_socket_directories='$root/prod-sock' -p 56401" -w start >/dev/null
record_process "$root/prod-data"
"$pg_ctl" -D "$root/sand-data" -l "$root/sand.log" -o "-c listen_addresses='' -c unix_socket_directories='$root/sand-sock' -p 56402" -w start >/dev/null
record_process "$root/sand-data"
FRESH_TEST_ROOT="$root" FRESH_TEST_TOKEN="$token" FRESH_TEST_PRODUCTION_SOCKET="$root/prod-sock" \
FRESH_TEST_SANDBOX_SOCKET="$root/sand-sock" FRESH_TEST_PRODUCTION_PORT=56401 FRESH_TEST_SANDBOX_PORT=56402 \
USER="$(id -un)" "$node" --test "$repo/scripts/tests/sandbox-fresh-measure-pg.test.cjs"

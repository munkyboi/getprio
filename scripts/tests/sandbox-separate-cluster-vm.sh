#!/usr/bin/env bash
set -euo pipefail

# Disposable Linux VM only. This is a topology rehearsal, not an installer.
# Its database uses trust authentication and synthetic data only.
pg_bin=${1:?supply the VM PostgreSQL binary directory}
[[ "$pg_bin" == /usr/lib/postgresql/*/bin && -x "$pg_bin/initdb" && -x "$pg_bin/pg_ctl" && -x "$pg_bin/psql" ]] || exit 2
dir=$(mktemp -d /tmp/getprio-sandbox-cluster-test.XXXXXXXX)
chown postgres:postgres "$dir"
export TEST_PG_BIN="$pg_bin" TEST_PG_DIR="$dir"
printf 'Retained synthetic fixture: %s\n' "$dir"
unshare --net --fork --kill-child bash -c '
  set -euo pipefail
  /usr/sbin/ip link set lo up
  [[ "$(/usr/sbin/ip -o link show | wc -l | tr -d " ")" == 1 ]]
  [[ -z "$(/usr/sbin/ip -4 route show)" && -z "$(/usr/sbin/ip -6 route show)" ]]
  data="$TEST_PG_DIR/data"
  started=0
  cleanup() {
    if [[ "$started" == 1 ]]; then
      runuser -u postgres -- "$TEST_PG_BIN/pg_ctl" -D "$data" stop -m fast -w
    elif [[ -f "$data/postmaster.pid" ]]; then
      printf "%s\n" "Uncertain synthetic PostgreSQL state; inspect the retained fixture before retrying." >&2
    fi
  }
  trap cleanup EXIT
  runuser -u postgres -- "$TEST_PG_BIN/initdb" -D "$data" --auth=trust --no-instructions >/dev/null
  runuser -u postgres -- "$TEST_PG_BIN/pg_ctl" -D "$data" -l "$TEST_PG_DIR/postgres.log" \
    -o "-h 127.0.0.1 -p 55432 -k $TEST_PG_DIR" -w start >/dev/null
  started=1
  runuser -u postgres -- "$TEST_PG_BIN/psql" -h 127.0.0.1 -p 55432 -d postgres -v ON_ERROR_STOP=1 \
    -c "CREATE ROLE sandbox_runtime LOGIN" -c "CREATE DATABASE sandbox_test OWNER sandbox_runtime" >/dev/null
  actual=$(runuser -u postgres -- "$TEST_PG_BIN/psql" -h 127.0.0.1 -p 55432 -U sandbox_runtime -d sandbox_test -Atc "SELECT current_database() || '\''/'\'' || current_user")
  [[ "$actual" == sandbox_test/sandbox_runtime ]]
  printf "%s\n" "PASS: separate synthetic PostgreSQL cluster and sandbox role reachable inside private namespace."
'

#!/usr/bin/env bash
set -euo pipefail

# Disposable Linux VM only. A fresh synthetic directory is retained for review.
pg_bin=${1:?expected PostgreSQL binary directory}
[[ "$(id -u)" == 0 && "$pg_bin" == /usr/lib/postgresql/*/bin && -x "$pg_bin/initdb" && -x "$pg_bin/pg_controldata" ]] || exit 2
uid=$(id -u postgres); gid=$(id -g postgres)
[[ "$uid" -gt 0 && "$gid" -gt 0 ]]
dir=$(mktemp -d /tmp/getprio-cluster-init-test.XXXXXXXX)
chown "$uid:$gid" "$dir"; chmod 700 "$dir"
printf 'Retained synthetic fixture: %s\n' "$dir"
printf '%s\n' 'synthetic-password-not-production-123' | /usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups -- \
  /usr/bin/dash -c '/usr/bin/cat | exec "$@"' sandbox-initdb \
  "$pg_bin/initdb" -D "$dir/data" -U postgres --auth-local=peer --auth-host=scram-sha-256 --pwfile=/dev/stdin --no-instructions >/dev/null
evidence=$(/usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups -- "$pg_bin/pg_controldata" "$dir/data")
[[ "$evidence" =~ Database\ system\ identifier:[[:space:]]+[1-9][0-9]* ]]
[[ -f "$dir/data/PG_VERSION" && ! -e "$dir/data/postmaster.pid" ]]
printf '%s\n' 'PASS: unprivileged initdb accepted stdin password; cluster initialized without starting a server.'
